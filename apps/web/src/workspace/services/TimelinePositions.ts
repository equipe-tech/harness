import type { ThreadId } from '@harness/contracts/ids'
import { Cache, Context, Effect, Layer } from 'effect'

export type ReadingPosition = {
  readonly page: string
  readonly entry: string | undefined
  readonly offset: number
}

export class TimelinePositions extends Context.Service<
  TimelinePositions,
  Cache.Cache<ThreadId, ReadingPosition | null>
>()('workspace/TimelinePositions') {
  static readonly layer = Layer.effect(
    this,
    Cache.make<ThreadId, ReadingPosition | null>({
      capacity: 100,
      timeToLive: '30 minutes',
      lookup: () => Effect.succeed(null),
    }),
  )
}
