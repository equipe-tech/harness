import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

export type CachedHistory = (
  id: ThreadId,
) => Effect.Effect<ReadonlyArray<ThreadEvent> | undefined, unknown>

type Source = {
  readonly recordedAt: boolean
  readonly events:
    | ((id: ThreadId) => Effect.Effect<ReadonlyArray<ThreadEvent>, unknown>)
    | undefined
}

export const readThreadHistory = (
  id: ThreadId,
  { events, recordedAt }: Source,
  cached?: CachedHistory,
) =>
  Effect.gen(function* () {
    if (!events) {
      return []
    }

    const held = recordedAt && cached ? yield* cached(id) : undefined

    return held ?? (yield* events(id))
  }).pipe(Effect.mapError(unavailable))
