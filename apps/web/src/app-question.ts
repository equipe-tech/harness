import type { ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Scope } from 'effect'
import type { HttpClient } from 'effect/http'
import type { View } from 'effect/ui'

import type { H } from './app-sheet.ts'
import { AppMessage, idleStop } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { threadContext } from './workspace/components/ComposerContext.ts'
import { QuestionCard } from './workspace/components/QuestionCard.ts'
import { idleArchiveChange, threadChangeFailureText } from './workspace/components/ThreadArchive.ts'
import { threadModelLabel } from './workspace/model-menu.ts'
import { runNotice } from './workspace/run-notice.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import { isSideChat } from './workspace/thread-summary.ts'
import { shownPreview } from './workspace/worker-panel.ts'

type Slot = View.Input<typeof AppMessage.Type, HttpClient.HttpClient | Scope.Scope>

const questionNotice = (thread: ThreadDetail, state: AppModel) => {
  const archive = state.archives[thread.id] ?? idleArchiveChange

  return archive.error === null
    ? runNotice(thread, blankDraft, state.stops[thread.id] ?? idleStop)
    : threadChangeFailureText(archive.error, 'archive')
}

const chosenAnswer = (
  { answerDrafts, boardPick }: AppModel,
  id: ThreadId,
  toolCallId: ToolCallId,
) => {
  const kept = answerDrafts[id]

  return {
    ...(kept?.toolCallId === toolCallId && { saved: kept.draft }),
    ...(boardPick?.toolCallId === toolCallId && { pick: boardPick }),
  }
}

export const questionArea = (
  h: H,
  thread: ThreadDetail,
  question: NonNullable<ThreadDetail['pendingQuestion']>,
  live: boolean,
  state: AppModel,
  slots: { readonly above: Slot; readonly tray: Slot },
  next: string | undefined,
  decisions: ProjectDecisions | null,
) => {
  const { toolCallId } = question
  const docked = shownPreview(state.workerPanel, question)

  const notice = questionNotice(thread, state)

  return h.section
    .class('composer-area')
    .attr('aria-label', question.questions.length === 1 ? 'Question' : 'Questions')
    .children(
      slots.above,
      slots.tray,
      notice !== undefined && h.p.class('composer-notice').attr('role', 'alert').children(notice),
      QuestionCard(h, {
        key: `${thread.id}-${toolCallId}`,
        props: {
          id: thread.id,
          toolCallId,
          questions: question.questions,
          live,
          decisions,
          ...chosenAnswer(state, thread.id, toolCallId),
          ...(next !== undefined && { next }),
          ...(isSideChat(thread)
            ? { inline: true }
            : state.arrival === 'Question' && { arrived: true }),
          ...(docked && { docked: docked.preview }),
        },
        onEmit: {
          Edited: ({ draft }) => AppMessage.EditedAnswer({ id: thread.id, toolCallId, draft }),
          ChangedPreview: ({ question: index, option }) =>
            option === null
              ? AppMessage.ClosedPreview()
              : AppMessage.PickedPreview({ preview: { toolCallId, question: index, option } }),
          Submitted: ({ inputId }) =>
            AppMessage.SubmittedAnswer({ id: thread.id, toolCallId, inputId }),
          Settled: ({ accepted }) =>
            AppMessage.SettledAnswer({ id: thread.id, toolCallId, accepted }),
        },
      }),
      threadContext(h, thread, threadModelLabel(h, thread)),
    )
}
