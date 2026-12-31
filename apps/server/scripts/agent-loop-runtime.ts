import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority, ThreadOwner } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, FileSystem, Option } from 'effect'

import { CellWorkerFactory } from '../../../packages/agent-loop/src/cell-worker-pool.ts'
import { makeServerBundle } from '../../desktop/scripts/server-bundle.ts'
import { attemptReads, runAttempt } from '../src/thread-attempt.ts'
import type { Attempt } from '../src/thread-attempt.ts'
import type { makeThreadEnvironment } from '../src/thread-environment.ts'
import type { ThreadLookup } from '../src/thread-lookup.ts'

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
  readonly authority: ThreadAuthority
  readonly stored: ThreadLookup
  readonly home: string
  readonly environment: Effect.Success<ReturnType<typeof makeThreadEnvironment>>
}

export const runTurn = (
  { database, authority, stored, home, environment }: TurnServices,
  threadId: ThreadId,
  text: string,
  mark: (name: string) => void,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const attempt: Attempt = {
      _tag: 'Input',
      request: { id: threadId, inputId: InputId.make(crypto.randomUUID()), text },
      account: undefined,
      mentions: undefined,
      priority: 'Command',
      accepted: Deferred.makeUnsafe<InputId, WorkspaceError>(),
    }

    const own = Effect.fnUntraced(function* (owner: ThreadOwner) {
      mark('thread_locked')

      const found = yield* stored(threadId)

      if (Option.isNone(found)) {
        return yield* Effect.die(new Error(`Thread ${threadId} is missing from the catalog`))
      }

      mark('thread_loaded')

      const context = yield* environment.runtime(found.value)

      mark('runtime_ready')

      const run = runAttempt(database, fs, home, stored)(attempt, found.value)

      yield* owner.trackRun(
        Effect.andThen(
          Effect.sync(() => mark('run_tracked')),
          run,
        ).pipe(Effect.provideContext(context)),
      )
    }, Effect.scoped)

    yield* authority.withOwnership(threadId, own).pipe(attemptReads(attempt))

    return yield* Deferred.await(attempt.accepted)
  })
