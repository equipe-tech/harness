import type { NoticeId } from '@harness/contracts/ids'
import type { RecordedAt, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { noQueuedInputs } from './queued-inputs.ts'
import type { QueuedInputs } from './queued-inputs.ts'
import type { RunBoundary } from './run-boundary.ts'

export type ProjectedWork = Required<Pick<ThreadDetail, 'timeline' | 'runningTools'>> &
  Pick<ThreadDetail, 'runUsage'>

export type TimelineSeal = RunBoundary &
  Pick<ProjectedWork, 'timeline' | 'runningTools'> & {
    readonly queued: QueuedInputs
    readonly notices: ReadonlyMap<NoticeId, Extract<ThreadEvent, { _tag: 'ThreadNoticeQueued' }>>
    readonly compaction: Extract<ThreadEvent, { _tag: 'CompactionRequested' }> | undefined
    readonly boundaryAt: typeof RecordedAt.Type
  }

export const emptySeal: TimelineSeal = {
  index: 0,
  runs: new Set(),
  cells: new Set(),
  timeline: [],
  runningTools: [],
  queued: noQueuedInputs,
  notices: new Map(),
  compaction: undefined,
  boundaryAt: null,
}
