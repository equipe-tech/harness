import { ThreadId } from '@harness/contracts/ids'
import { ForkedResponse, ForkThread } from '@harness/contracts/thread-fork'
import { threadTitleLimit, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema } from 'effect'
import { Command } from 'effect/ui'

import type { ArchiveChange } from './components/ThreadArchive.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'
import { hasParent, isArchived } from './thread-summary.ts'
import { isMessage } from './turns.ts'

const { title } = ForkThread.fields

const response = Schema.optionalKey(ForkedResponse)

export const ThreadFork = Schema.Struct({
  id: ThreadId,
  title,
  response,
  navigation: Schema.Natural,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ThreadFork = typeof ThreadFork.Type

export const ThreadForks = Schema.Record(Schema.String, ThreadFork)

export const threadForkMessages = {
  RequestedFork: { thread: ThreadId, response },
  NamedFork: { thread: ThreadId, id: ThreadId, response },
  FailedFork: { thread: ThreadId, id: ThreadId, reason: WorkspaceError.fields.reason },
  ListedFork: { thread: ThreadId, id: ThreadId },
}

export class BeginFork extends Command.Service<BeginFork>()('workspace/BeginFork', {
  args: ForkThread.fields,
  success: ThreadId,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        requireServerSupport(client.ForkThread(request)).pipe(
          Effect.retry({
            times: 2,
            schedule: Schedule.spaced('400 millis'),
            while: ({ reason }) => reason === 'Unavailable',
          }),
        ),
    ),
  )
}

const suffix = ' fork'

export const forkTitle = (source: string) =>
  title.make(`${source.slice(0, threadTitleLimit - suffix.length).trim()}${suffix}`)

export const forkPending = (fork: ThreadFork | undefined) => fork?.error === null

const sameResponse = Schema.toEquivalence(Schema.UndefinedOr(ForkedResponse))

export const retriesFork = (fork: ThreadFork, next: ForkedResponse | undefined) =>
  fork.error === 'Unavailable' && sameResponse(fork.response, next)

export const hostsForks = (thread: ThreadSummary, change?: ArchiveChange) =>
  !thread.starting && !hasParent(thread) && !isArchived(thread, change)

export const latestForkTarget = ({
  id,
  timeline,
  inherited,
}: ThreadDetail): { readonly response?: ForkedResponse } | undefined => {
  const reply = timeline.findLast((entry) => isMessage(entry) && entry.forkable === true)

  if (reply !== undefined) {
    return { response: { thread: id, sequence: reply.sequence } }
  }

  return inherited && {}
}

const failures: Partial<Record<WorkspaceError['reason'], string>> = {
  Archived: 'Unarchive this thread before you fork it.',
  InvalidInput: 'This response can no longer be forked.',
  NotFound: 'This thread is no longer available.',
  ReadOnly: 'This workspace is read-only.',
  ServerOutdated: 'Update the Harness server to fork this thread.',
  Unauthorized: 'Unlock Harness again to fork this thread.',
}

export const forkNotice = (fork: ThreadFork | undefined, navigation: number) =>
  fork === undefined || fork.error === null || fork.navigation !== navigation
    ? undefined
    : (failures[fork.error] ?? 'Could not fork this response. Try again.')
