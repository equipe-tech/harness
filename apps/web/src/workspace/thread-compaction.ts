import { CompactionId, ThreadId } from '@harness/contracts/ids'
import { CompactionReceipt } from '@harness/contracts/thread-compaction'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { tokenCount } from './components/UsageMeter.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'
import { isWorker } from './thread-summary.ts'
import { isUserMessage } from './turns.ts'

export const Compaction = Schema.Struct({
  sending: Schema.Boolean,
  problem: Schema.NullOr(
    Schema.Union([WorkspaceError.fields.reason, Schema.Literal('WaitingForAnswer')]),
  ),
})

export type Compaction = typeof Compaction.Type

type Compactions = Readonly<Record<string, Compaction>>

export const isCompacting = (compactions: Compactions, id: ThreadId) =>
  compactions[id]?.sending === true

export const withoutProblem = (compactions: Compactions, id: ThreadId): Compactions => {
  const compaction = compactions[id]

  return compaction === undefined || compaction.problem === null
    ? compactions
    : { ...compactions, [id]: { ...compaction, problem: null } }
}

export const compactionMessages = {
  RequestedCompaction: { id: ThreadId },
  SettledCompaction: { id: ThreadId, receipt: CompactionReceipt },
  FailedCompaction: { id: ThreadId, reason: WorkspaceError.fields.reason },
}

export class CompactThreadContext extends Command.Service<CompactThreadContext>()(
  'workspace/CompactThreadContext',
  { args: { id: ThreadId }, success: CompactionReceipt, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id }) =>
          Effect.suspend(() =>
            requireServerSupport(
              client.CompactThread({ id, compaction: CompactionId.make(crypto.randomUUID()) }),
            ),
          ),
    ),
  )
}

const queued = (entry: TimelineEntry) => entry._tag === 'Compaction' && entry.status === 'Queued'

export const compactable = (thread: ThreadDetail, compaction: Compaction | undefined) =>
  !thread.starting &&
  !isWorker(thread) &&
  thread.pendingQuestion === undefined &&
  compaction?.sending !== true &&
  thread.timeline.some(isUserMessage) &&
  !(thread.status === 'Running' && thread.timeline.some(queued))

const problems: Partial<Record<NonNullable<Compaction['problem']>, string>> = {
  WaitingForAnswer: 'Answer the question before you compact the context.',
  Busy: 'Another process is using this thread. Try again in a moment.',
  NotFound: 'This thread no longer exists.',
  Unauthorized: 'Unlock Harness again to compact the context.',
  ReadOnly: 'This workspace is read-only.',
  Archived: 'Unarchive this thread before you compact the context.',
  WorkingDirectoryMissing:
    'The working directory of this thread is missing. Restore it before you compact the context.',
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
}

export const compactionProblem = (compaction: Compaction | undefined) =>
  compaction === undefined || compaction.problem === null
    ? undefined
    : (problems[compaction.problem] ?? 'Could not compact the context. Try again.')

export const compactionText = ({
  status,
  tokens,
}: Extract<TimelineEntry, { _tag: 'Compaction' }>) => {
  switch (status) {
    case 'Queued':
      return 'Context compaction starts when this run ends'
    case 'Compacted':
      return tokens
        ? `Context compacted ${tokenCount(tokens.before)} → ${tokenCount(tokens.after)} tokens`
        : 'Context compacted'
    case 'NothingToCompact':
      return 'Nothing to compact yet'
    case 'Stopped':
      return 'Context compaction stopped'
    case 'Failed':
      return 'Context compaction failed'
  }
}
