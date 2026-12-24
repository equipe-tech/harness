import { serverDatabase } from '@harness/agent-loop/thread-database'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, FileSystem, Option } from 'effect'

import { CellWorkerFactory } from '../../../packages/agent-loop/src/cell-runtime.ts'
import { makeServerBundle } from '../../desktop/scripts/server-bundle.ts'
import type { DirectoryInspection } from '../src/checkout-access.ts'
import { makeOwnerTurns } from '../src/owner-turns.ts'
import { admitAttempt, admitReply } from '../src/thread-admission.ts'
import type { AttemptAdmission } from '../src/thread-admission.ts'
import { attemptReads, runAttempt } from '../src/thread-attempt.ts'
import type { Attempt } from '../src/thread-attempt.ts'
import { makeThreadClaims, ownClaimed } from '../src/thread-claims.ts'
import type { makeThreadEnvironment } from '../src/thread-environment.ts'

export type CellWorkerVariant = 'source' | 'bundled'

const bundledCellWorker = (directory: string) =>
  Effect.gen(function* () {
    const build = yield* Effect.promise(() => makeServerBundle(directory).cellWorker())
    const [output] = build.outputs

    if (!build.success || output === undefined) {
      return yield* Effect.die(
        new Error(`Could not bundle the cell worker: ${build.logs.join('\n')}`),
      )
    }

    const bundle = Bun.pathToFileURL(output.path)

    return () => new Worker(bundle, { smol: true })
  })

export const withCellWorker =
  (variant: CellWorkerVariant, directory: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    variant === 'source'
      ? effect
      : Effect.flatMap(bundledCellWorker(directory), (factory) =>
          Effect.provideService(effect, CellWorkerFactory, factory),
        )

export type TurnServices = {
  readonly database: string
  readonly home: string
  readonly environment: Effect.Success<ReturnType<typeof makeThreadEnvironment>>
}

export const runTurn = (
  { database, home, environment }: TurnServices,
  threadId: ThreadId,
  text: string,
  runtimeReady: () => void,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const attempt: Attempt = {
      _tag: 'Input',
      request: { id: threadId, inputId: InputId.make(crypto.randomUUID()), text },
      account: undefined,
      mentions: undefined,
      accepted: Deferred.makeUnsafe<InputId, WorkspaceError>(),
    }

    const own = Effect.fnUntraced(function* (
      admission: AttemptAdmission,
      inspection?: DirectoryInspection,
    ) {
      const { thread: found, coverage } = admission

      if (Option.isNone(found)) {
        return yield* Effect.die(new Error(`Thread ${threadId} is missing from the catalog`))
      }

      const context = yield* environment.runtime(found.value, coverage, inspection)

      environment.remember(threadId, found.value.cwd)

      runtimeReady()

      yield* environment.locks.trackThreadRun(
        threadId,
        runAttempt(database, fs, home)(attempt, found.value, admission).pipe(
          Effect.provideContext(context),
          attemptReads(attempt),
        ),
      )
    }, Effect.scoped)

    const claimThread = makeThreadClaims({
      storage: yield* serverDatabase(database),
      turns: makeOwnerTurns(),
      locks: environment.locks,
      hasAttempt: () => false,
    })

    const claimed = yield* Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(claimThread(threadId), (claim) =>
        claim
          ? restore(
              Effect.all(
                [
                  admitReply(database, attempt.request, { titles: false }),
                  environment.inspect(threadId),
                ],
                { concurrency: 'unbounded' },
              ),
            ).pipe(
              Effect.flatMap(([admission, inspection]) =>
                admission
                  ? Effect.as(
                      restore(ownClaimed(threadId, claim, own(admission, inspection))),
                      true,
                    )
                  : Effect.succeed(false),
              ),
              Effect.ensuring(Effect.sync(claim.abandon)),
            )
          : Effect.succeed(false),
      ),
    )

    if (!claimed) {
      yield* environment.locks.withThreadLock(
        threadId,
        Effect.flatMap(admitAttempt(database, attempt, false), (admission) => own(admission)),
      )
    }

    return yield* Deferred.await(attempt.accepted)
  })
