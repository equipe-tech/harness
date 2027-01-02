import type { InputId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { submitDraft } from './app-stop-retry.ts'
import type { Preferences } from './settings/preferences.ts'
import { conversation } from './workspace/components/Conversation.ts'
import type { StopRetry } from './workspace/components/RunStop.ts'
import type { ThreadLinks } from './workspace/components/ThreadLink.ts'
import type { OpenedMessage } from './workspace/opened-message.ts'
import { isSideChat } from './workspace/thread-summary.ts'

type Message = typeof AppMessage.Type

type Timeline = {
  readonly markRead: boolean
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly display: Preferences['workDisplay']
  readonly links: ThreadLinks<Message>
  readonly summary: ThreadSummary | undefined
  readonly retained: boolean
  readonly pending: { readonly text: string; readonly inputId?: InputId } | undefined
  readonly retry: StopRetry<Message> | undefined
  readonly opened: OpenedMessage | null
}

const timeline = (
  h: H,
  data: ThreadDetail,
  markRead: boolean,
  workers: Timeline['workers'],
  display: Timeline['display'],
  links: Timeline['links'],
  summary: Timeline['summary'],
  retained: boolean,
  pendingText: string | undefined,
  pendingInput: InputId | undefined,
  stop: number | undefined,
  blocked: boolean,
  sending: boolean,
  opened: OpenedMessage | null,
) =>
  conversation(h, data, markRead, workers, display, {
    links,
    summary,
    retained,
    ...(isSideChat(data) && {
      label: 'Side chat conversation',
      empty: 'Ask about this thread.',
    }),
    pending:
      pendingText === undefined
        ? undefined
        : { text: pendingText, ...(pendingInput && { inputId: pendingInput }) },
    opened: { message: opened, showed: AppMessage.ShowedMessage() },
    retry: stop === undefined ? undefined : { stop, blocked, sending, send: submitDraft(data.id) },
  })

export const chatTimeline = (
  h: H,
  data: ThreadDetail,
  { markRead, workers, display, links, summary, retained, pending, retry, opened }: Timeline,
) =>
  h.lazy(
    timeline,
    data,
    markRead,
    workers,
    display,
    links,
    summary,
    retained,
    pending?.text,
    pending?.inputId,
    retry?.stop,
    retry?.blocked === true,
    retry?.sending === true,
    opened,
  )
