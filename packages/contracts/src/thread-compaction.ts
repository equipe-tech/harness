import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { CompactionId, ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

export const compactionsHeader = 'x-harness-compactions'

export const CompactionTokens = Schema.Struct({ before: Schema.Natural, after: Schema.Natural })

export type CompactionTokens = typeof CompactionTokens.Type

export const CompactionStatus = Schema.Literals([
  'Compacted',
  'NothingToCompact',
  'Stopped',
  'Failed',
])

export type CompactionStatus = typeof CompactionStatus.Type

export const CompactionReceipt = Schema.Literals([
  ...CompactionStatus.literals,
  'Queued',
  'WaitingForAnswer',
])

export type CompactionReceipt = typeof CompactionReceipt.Type

export const CompactThread = Schema.Struct({
  id: ThreadId,
  compaction: CompactionId.check(Schema.isMaxLength(100)),
})

export type CompactThread = typeof CompactThread.Type

export const compactionRpcs = [
  Rpc.make('CompactThread', {
    payload: CompactThread,
    success: CompactionReceipt,
    error: WorkspaceError,
  }),
] as const
