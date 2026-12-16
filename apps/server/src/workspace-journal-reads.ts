import { ReaderPriority } from '@harness/agent-loop/thread-database'
import type { serverDatabase } from '@harness/agent-loop/thread-database'
import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Cache, Data, Effect, Option, Semaphore } from 'effect'

type Read = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>['workspaceChanges']

class Interval extends Data.Class<{
  readonly epoch: string
  readonly after: number
  readonly through: number
}> {}

export const makeWorkspaceJournalReads = Effect.fnUntraced(function* (read: Read) {
  const permit = yield* Semaphore.make(1)

  const reads = yield* Cache.make({
    capacity: 1,
    timeToLive: 0,
    lookup: ({ epoch, after }: Interval) =>
      Effect.yieldNow.pipe(
        Effect.andThen(read({ epoch, sequence: after })),
        Effect.provideService(ReaderPriority, 'Workspace'),
        permit.withPermitsIfAvailable(1),
        Effect.map(Option.getOrNull),
      ),
  })

  return (from: WorkspaceCheckpoint, to: WorkspaceCheckpoint) =>
    from.epoch !== to.epoch || from.sequence > to.sequence
      ? Effect.succeed(null)
      : Cache.get(
          reads,
          new Interval({ epoch: from.epoch, after: from.sequence, through: to.sequence }),
        )
})
