import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { WorkspaceClient, workspaceFailure } from './services/WorkspaceClient.ts'
import { isArchived, isWorker, unreadResult } from './thread-summary.ts'

export const newerActivity = (row: ThreadSummary | undefined, detail: ThreadDetail) => {
  if (row?.alert) {
    return row.alert.sequence > (detail.alert?.sequence ?? detail.sequence)
  }

  return (row?.lastActivityAt ?? 0) > (detail.lastActivityAt ?? 0)
}

export const failureSeen = (row: ThreadSummary | undefined, detail: ThreadDetail) =>
  row?.unseenFailure === false &&
  row.alert?.kind === 'Failed' &&
  detail.alert?.kind === 'Failed' &&
  row.alert.sequence === detail.alert.sequence

export const threadReadRequest = (thread: ThreadSummary) => {
  const { id, alert } = thread

  if (
    !unreadResult(thread) ||
    isArchived(thread) ||
    isWorker(thread) ||
    alert?.kind !== thread.status
  ) {
    return undefined
  }

  return { id, sequence: alert.sequence }
}

const displayedResult = (thread: ThreadDetail) => {
  if (thread.alert === undefined || isWorker(thread) || isArchived(thread)) {
    return { id: thread.id, sequence: thread.sequence }
  }

  return threadReadRequest(thread)
}

export const viewedThreadRead = (thread: ThreadDetail, summary: ThreadSummary | undefined) => {
  if (
    thread.pendingQuestion ||
    !unreadResult(thread) ||
    thread.sequence === 0 ||
    newerActivity(summary, thread) ||
    failureSeen(summary, thread)
  ) {
    return undefined
  }

  const request = displayedResult(thread)

  return request && request.sequence <= thread.sequence ? request : undefined
}

export const markThreadRead = (request: { readonly id: ThreadId; readonly sequence: number }) =>
  Effect.flatMap(WorkspaceClient, (client) =>
    client.MarkThreadRead(request).pipe(Effect.mapError(workspaceFailure)),
  )
