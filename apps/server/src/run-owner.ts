import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { projectThreadRun, runIsObserved } from '@harness/agent-loop/thread-status'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SteerThreadRun } from '@harness/contracts/workspace-rpc'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, FileSystem, Option, RcMap, Semaphore } from 'effect'

import { resolveSkillMentions } from './skills.ts'
import {
  clientInputRejection,
  inputRejection,
  savedEvents,
  savedReceipt,
  storedThread,
} from './thread-attempt.ts'
import type { Attempt } from './thread-attempt.ts'
import type { makeThreadEnvironment } from './thread-environment.ts'
import { unavailable } from './workspace-unavailable.ts'

type Execution = {
  readonly database: string
  readonly fs: FileSystem.FileSystem
  readonly home: string
  readonly attempts: ReadonlyMap<ThreadId, Attempt>
  readonly runtime: Effect.Success<ReturnType<typeof makeThreadEnvironment>>['runtime']
}

const runOwner = (id: ThreadId, loop: AgentLoop['Service']) => ({
  steer: (request: SteerThreadRun, mentions: ReadonlyArray<Mention>) =>
    loop
      .steer(request, mentions)
      .pipe(
        Effect.mapError((error) =>
          error._tag === 'ThreadStoreError' ? unavailable() : inputRejection(error),
        ),
      ),
  cancel: (runId: RunId) => loop.cancel(id, runId),
  cancelInput: (inputId: InputId) => loop.cancelInput(id, inputId),
  withdrawInput: (inputId: InputId) => loop.withdrawInput(id, inputId),
})

export type RunOwner = ReturnType<typeof runOwner>

const coordinator = Effect.fnUntraced(function* (database: string, id: ThreadId) {
  const found = yield* storedThread(database, id)
  const rejection = clientInputRejection(found)

  if (rejection) {
    return yield* rejection
  }

  if (Option.isNone(found)) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }

  return found.value
})

const steerWaitingRun = (
  { database, fs, runtime }: Execution,
  request: SteerThreadRun,
  mentions: ReadonlyArray<Mention>,
) =>
  withThreadLock(
    database,
    request.id,
    Effect.gen(function* () {
      const thread = yield* coordinator(database, request.id)
      const prior = yield* savedReceipt(database, request)

      if (Option.isSome(prior)) {
        return prior.value.inputId
      }

      const history = yield* savedEvents(database, request.id)
      const run = projectThreadRun(history)

      if (run.runId !== request.runId || !runIsObserved(history, false, run)) {
        return yield* new WorkspaceError({ reason: 'RunChanged' })
      }

      const loop = Context.get(yield* runtime(thread), AgentLoop)

      return yield* runOwner(request.id, loop).steer(request, mentions)
    }).pipe(Effect.scoped),
  ).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.catchTags({
      ThreadLockError: ({ reason }) => Effect.fail(new WorkspaceError({ reason })),
      ThreadStoreError: () => Effect.fail(unavailable()),
    }),
  )

const acquiring = (attempt: Attempt | undefined) =>
  attempt?._tag === 'Continuation' && attempt.claim && !Deferred.isDoneUnsafe(attempt.started)

export const makeRunOwners = Effect.fnUntraced(function* (execution: Execution) {
  const { database, attempts, fs, home } = execution
  const owners = new Map<ThreadId, RunOwner>()
  const admissions = yield* RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) })

  const admit = <A, E>(id: ThreadId, operation: Effect.Effect<A, E>) =>
    Effect.scoped(Effect.flatMap(RcMap.get(admissions, id), (gate) => gate.withPermit(operation)))

  const register = (id: ThreadId, loop: AgentLoop['Service']) =>
    Effect.acquireRelease(
      Effect.sync(() => owners.set(id, runOwner(id, loop))),
      () =>
        admit(
          id,
          Effect.sync(() => owners.delete(id)),
        ),
    )

  const steer = (request: SteerThreadRun) =>
    admit(
      request.id,
      Effect.gen(function* () {
        const { id } = request
        const thread = yield* coordinator(database, id)
        const prior = yield* savedReceipt(database, request)

        if (Option.isSome(prior)) {
          return prior.value.inputId
        }

        const mentions = yield* resolveSkillMentions(fs, thread.cwd, home, request.mentions ?? [])
        const current = attempts.get(id)
        const owner = owners.get(id)

        if (acquiring(current) || (current && !owner)) {
          return yield* new WorkspaceError({ reason: 'Busy' })
        }

        return yield* owner
          ? owner.steer(request, mentions)
          : steerWaitingRun(execution, request, mentions)
      }),
    )

  return {
    register,
    steer,
    get: (id: ThreadId) => owners.get(id),
    has: (id: ThreadId) => owners.has(id),
  }
})
