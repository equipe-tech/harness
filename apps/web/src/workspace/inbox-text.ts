import type { ThreadAlertPreview, ThreadSummary } from '@harness/contracts/workspace-rpc'

import { alertDetail, labelText } from '../settings/alert-content.ts'
import { threadRowDetail } from './thread-row-detail.ts'

const textLimit = 240

export const inboxText = (thread: ThreadSummary, previews: ReadonlyArray<ThreadAlertPreview>) => {
  const { id, alert } = thread

  const preview = previews.find(
    (entry) => entry.id === id && entry.kind === alert?.kind && entry.sequence === alert.sequence,
  )

  const detail = labelText(alertDetail(thread, preview?.text ?? null) ?? '')

  return detail.slice(0, textLimit) || (threadRowDetail(thread, null) ?? '')
}
