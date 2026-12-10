import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

export const continuable = (thread: ThreadDetail) =>
  thread.status !== 'Running' &&
  thread.coordinator === undefined &&
  thread.pendingQuestion === undefined &&
  thread.failure?.reason !== 'RunActivityUnavailable' &&
  (thread.status === 'Failed' || thread.timeline.at(-1)?._tag === 'RunStopped')
