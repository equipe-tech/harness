import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { PendingQuestion, ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Scope } from 'effect'
import type { HttpClient } from 'effect/http'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { threadContext } from './workspace/components/ComposerContext.ts'
import { QuestionCard } from './workspace/components/QuestionCard.ts'
import { idleArchiveChange, threadChangeFailureText } from './workspace/components/ThreadArchive.ts'
import { isRemote } from './workspace/environments.ts'
import { threadModelLabel } from './workspace/model-menu.ts'
import { questionOwner } from './workspace/room-panel.ts'
import { runNotice } from './workspace/run-notice.ts'
import { idleStop } from './workspace/run-stop-state.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import { isSideChat } from './workspace/thread-summary.ts'
import { shownPreview } from './workspace/worker-panel.ts'

type Slot = View.Input<typeof AppMessage.Type, HttpClient.HttpClient | Scope.Scope>

export const QuestionForm = Html.ref('QuestionForm', 'section')
export const submittingAnswer = 'Submitting the answer…'

const questionNotice = (thread: ThreadDetail, state: AppModel) => {
  const archive = state.archives[thread.id] ?? idleArchiveChange

  return archive.error === null
    ? runNotice(thread, blankDraft, state.stops[thread.id] ?? idleStop)
    : threadChangeFailureText(archive.error, 'archive')
}

type Card = {
  readonly id: ThreadId
  readonly room?: boolean
  readonly live: boolean
  readonly inline: boolean
  readonly next?: string | undefined
  readonly submitted: (inputId: InputId) => typeof AppMessage.Type
  readonly settled: (accepted: boolean) => typeof AppMessage.Type
}

export const questionCard = (
  h: H,
  state: AppModel,
  question: PendingQuestion,
  { id, room, live, inline, next, submitted, settled }: Card,
) => {
  const { toolCallId, questions } = question
  const kept = state.answerDrafts[id]
  const docked = !room && shownPreview(state.workerPanel, question)

  return QuestionCard(h, {
    key: `${room ? 'room:' : ''}${id}-${toolCallId}`,
    props: {
      id,
      toolCallId,
      questions,
      live,
      ...(kept?.toolCallId === toolCallId && { saved: kept.draft }),
      ...(next !== undefined && { next }),
      ...(inline ? { inline: true } : state.arrival === 'Question' && { arrived: true }),
      ...(docked && { docked: docked.preview }),
      ...(isRemote(state) && { remote: true }),
    },
    onEmit: {
      Edited: ({ draft }) => AppMessage.EditedAnswer({ id, toolCallId, draft }),
      ChangedPreview: ({ question: index, option }) =>
        option === null
          ? AppMessage.ClosedPreview()
          : AppMessage.PickedPreview({ preview: { toolCallId, question: index, option } }),
      Submitted: ({ inputId }) => submitted(inputId),
      Settled: ({ accepted }) => settled(accepted),
    },
  })
}

export const questionArea = (
  h: H,
  thread: ThreadDetail,
  summary: ThreadSummary | undefined,
  question: PendingQuestion,
  live: boolean,
  state: AppModel,
  slots: {
    readonly above: Slot
    readonly tray: Slot
    readonly status: Slot
    readonly remote: boolean
  },
  next: string | undefined,
) => {
  const { id } = thread
  const { toolCallId } = question
  const area = h.section.class('composer-area')

  if (summary && questionOwner(state, summary, true) === 'Panel') {
    return area.children(
      state.rooms.answering?.thread === id &&
        h.p.class('composer-notice').children(submittingAnswer),
    )
  }

  const notice = questionNotice(thread, state)
  const inline = isSideChat(thread)

  const form = inline
    ? area
    : area.ref(QuestionForm).attrs({
        tabindex: '-1',
        id: h.id('thread-question', id),
      })

  return form
    .attr('aria-label', question.questions.length === 1 ? 'Question' : 'Questions')
    .children(
      slots.above,
      slots.status,
      slots.tray,
      notice !== undefined && h.p.class('composer-notice').attr('role', 'alert').children(notice),
      questionCard(h, state, question, {
        id,
        live,
        inline,
        next,
        submitted: (inputId) => AppMessage.SubmittedAnswer({ id, toolCallId, inputId }),
        settled: (accepted) => AppMessage.SettledAnswer({ id, toolCallId, accepted }),
      }),
      threadContext(h, thread, threadModelLabel(h, thread), slots.remote),
    )
}
