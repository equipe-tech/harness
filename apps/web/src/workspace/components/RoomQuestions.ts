import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { questionCard, submittingAnswer } from '../../app-question.ts'
import type { RoomPart, RoomView } from '../../app-room-view.ts'
import { openThread } from '../../app-sheet.ts'
import type { H, ThreadResult } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { counted } from '../count-label.ts'
import { roomMemberRows } from '../room-members.ts'
import { openRoomQuestion, questionOwner } from '../room-panel.ts'
import type { RoomQuestion } from '../room-panel.ts'
import { roomReconnecting } from './RoomMembers.ts'

export const RoomQuestionRow = Html.ref('RoomQuestionRow', 'button')

type Question = typeof RoomQuestion.Type

export const questionRowKey = ({ thread, sequence }: Question) =>
  `room-question:${thread}:${sequence}`

export const roomQuestionOwner = (
  state: AppModel,
  member: ThreadSummary,
  question: Question,
  thread: ThreadResult,
) => {
  const { rooms } = state

  const threadOpen =
    !state.composing && openThread(thread, member.id)?.pendingQuestion !== undefined

  const owner = questionOwner(
    threadOpen ? { ...state, rooms: { ...rooms, question } } : state,
    member,
    threadOpen,
  )

  if (
    owner === 'Thread' &&
    rooms.threadAnswer?.thread === member.id &&
    rooms.threadAnswer.sequence === question.sequence
  ) {
    return 'Submitting'
  }

  return owner
}

const openingQuestion = (h: H, question: Question, failed: boolean) =>
  h.div.class('room-question-opening').children(
    failed
      ? [
          h.p.attr('role', 'alert').children('Could not load the question.'),
          h.button
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attr('type', 'button')
            .on('click', AppMessage.OpenedRoomQuestion(question))
            .children('Try again'),
        ]
      : h.div
          .class('room-question-loading')
          .attrs({ role: 'progressbar', 'aria-label': 'Loading the question' })
          .children(h.span(), h.span()),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attr('type', 'button')
      .on('click', AppMessage.PickedThread({ id: question.thread }))
      .children('Go to question'),
  )

const roomForm = (h: H, view: RoomView, question: Question) => {
  const { key, queries, state } = view
  const { memberQuestion } = queries

  if (!AsyncResult.isSuccess(memberQuestion)) {
    return openingQuestion(
      h,
      question,
      AsyncResult.isFailure(memberQuestion) && !memberQuestion.waiting,
    )
  }

  const offline = roomReconnecting(queries)
  const { thread } = question
  const { toolCallId } = memberQuestion.value
  const answer = { key, thread, toolCallId }

  return h.div.attrs(describedHint(offline ? 'Waiting for the connection' : undefined)).children(
    questionCard(h, state, memberQuestion.value, {
      id: thread,
      room: true,
      inline: true,
      live: !offline && !view.workspace.preview,
      submitted: (inputId) => AppMessage.SubmittedRoomAnswer({ ...answer, inputId }),
      settled: (accepted) => AppMessage.SettledRoomAnswer({ ...answer, accepted }),
    }),
  )
}

const previewText = ({ queries }: RoomView, { thread, sequence }: Question, count: number) => {
  const { roomPreviews } = queries

  const preview =
    AsyncResult.isSuccess(roomPreviews) &&
    roomPreviews.value.find(
      (entry) => entry.id === thread && entry.kind === 'Waiting' && entry.sequence === sequence,
    )

  return (preview && preview.text) || counted(count, 'question')
}

const rowState = (
  { state, queries }: RoomView,
  member: ThreadSummary,
  question: Question,
  preview: string,
) => {
  const owner = roomQuestionOwner(state, member, question, queries.thread)
  const expanded = owner === 'Panel' && openRoomQuestion(state, member)
  const locked = state.rooms.answering !== null || owner === 'Submitting'

  const text =
    owner === 'Thread' ? 'Go to question' : owner === 'Submitting' ? submittingAnswer : preview

  const loaded = expanded && AsyncResult.isSuccess(queries.memberQuestion)

  return { owner, expanded, locked, text, loaded }
}

const questionRow = (
  h: H,
  view: RoomView,
  member: ThreadSummary,
  question: Question,
  preview: string,
  first: boolean,
) => {
  const { id, title } = member
  const { owner, expanded, locked, text, loaded } = rowState(view, member, question, preview)
  const details = h.id('room-question', id)
  const button = first ? h.button.ref(RoomQuestionRow) : h.button

  return h.li.key(questionRowKey(question)).children(
    button
      .class('worker-row')
      .attrs({
        type: 'button',
        'data-status': 'Waiting',
        'aria-label': `${title}, ${threadStatusLabel.Waiting}, ${text}`,
        'aria-expanded': `${expanded}`,
        'aria-controls': owner === 'Panel' ? details : h.id('thread-question', id),
        'aria-disabled': locked ? 'true' : undefined,
        ...describedHint(locked ? submittingAnswer : undefined),
      })
      .on('click', AppMessage.ToggledRoomQuestion(question))
      .children(
        owner === 'Panel' && icon(h, expanded ? 'chevronDown' : 'chevronRight'),
        threadStatus(h, 'Waiting'),
        h.span.class('room-ask-title truncate').attr('title', title).children(title),
        !loaded && h.span.class('room-preview truncate').children(text),
      ),
    h.div
      .attr('id', details)
      .on('focusin', AppMessage.FocusedOverviewRow({ row: questionRowKey(question) }))
      .on('focusout', ({ within }) =>
        within ? undefined : AppMessage.FocusedOverviewRow({ row: null }),
      )
      .children(expanded && roomForm(h, view, question)),
  )
}

const needsRow = (h: H, view: RoomView, member: ThreadSummary, first: ThreadId | undefined) => {
  const { id, title, alert, status } = member

  if (status === 'Waiting' && alert?.kind === 'Waiting') {
    const question = { thread: id, sequence: alert.sequence }

    return questionRow(
      h,
      view,
      member,
      question,
      previewText(view, question, alert.count),
      first === id,
    )
  }

  return h.li
    .key(id)
    .children(
      h.button
        .class('worker-row')
        .attrs({ type: 'button', 'data-status': status })
        .on('click', AppMessage.PickedThread({ id }))
        .children(
          threadStatus(h, status),
          h.span.class('room-ask-title truncate').attr('title', title).children(title),
          h.span.class('room-preview truncate').children(threadStatusLabel[status]),
        ),
    )
}

export const roomQuestions = (h: H, view: RoomView): RoomPart => {
  const { needs, first } = roomMemberRows(view.members)
  const heading = h.id('room-needs')

  return needs.length === 0
    ? undefined
    : h.section
        .class('room-needs')
        .attr('aria-labelledby', heading)
        .children(
          h.h3.attr('id', heading).children('Needs you'),
          h.ul.children(needs.map((row) => needsRow(h, view, row, first?.thread))),
        )
}
