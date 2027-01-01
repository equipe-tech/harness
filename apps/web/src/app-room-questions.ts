import { Effect, Record } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import { listedThread } from './app-queries.ts'
import { QuestionForm } from './app-question.ts'
import { lostThreadAnswer } from './app-room-subscriptions.ts'
import type { AppModel } from './app-state.ts'
import type { pickedThread } from './app-thread-navigation.ts'
import { GetMemberQuestion } from './queries/GetMemberQuestion.ts'
import { RoomHeading } from './workspace/components/RoomPanel.ts'
import {
  questionRowKey,
  roomQuestionOwner,
  RoomQuestionRow,
} from './workspace/components/RoomQuestions.ts'
import { membersExpanded, roomMemberRows, roomMembers } from './workspace/room-members.ts'
import { onScreenRoom, openRoomQuestion, roomKey, RoomQuestion } from './workspace/room-panel.ts'

type Update = Parameters<typeof pickedThread>[0]

type Question = typeof RoomQuestion.Type

type Answer = NonNullable<AppModel['rooms']['answering']>

const retryQuestion = Command.make(
  'workspace/RetryMemberQuestion',
  { args: RoomQuestion.fields },
  (question) => GetMemberQuestion.invalidate(question).pipe(Effect.as(Component.noop)),
)

const shownMembers = ({ model, queries: { workspace } }: Update) => {
  const room = onScreenRoom(model)

  return room && AsyncResult.isSuccess(workspace)
    ? roomMembers(workspace.value.threads, room, model.archives)
    : []
}

const namesQuestion = ({ rooms }: AppModel, { thread, sequence }: Question) =>
  typeof rooms.question !== 'string' &&
  rooms.question.thread === thread &&
  rooms.question.sequence === sequence

const matchesAnswer = ({ rooms }: AppModel, { thread, toolCallId }: Answer) =>
  rooms.answering?.thread === thread && rooms.answering.toolCallId === toolCallId

const visibleAnswer = (
  { model, queries }: Update,
  { key, thread }: Answer & { readonly key: string },
) => {
  const target = onScreenRoom(model)
  const member = listedThread(queries.workspace, thread)

  return target && roomKey(target) === key && member && openRoomQuestion(model, member)
}

const opened = AppDef.update('OpenedRoomQuestion', ($, { thread, sequence }) => {
  const { rooms } = $.model
  const question = { thread, sequence }

  if (rooms.answering) {
    return $.model
  }

  if (rooms.question !== 'First') {
    return namesQuestion($.model, question) && AsyncResult.isFailure($.queries.memberQuestion)
      ? $.run(retryQuestion.make(question))
      : $.model
  }

  const { first } = roomMemberRows(shownMembers($))

  return first?.thread === thread && first.sequence === sequence
    ? $.evolve({ rooms: { ...rooms, question } })
    : $.model
})

const toggled = AppDef.update('ToggledRoomQuestion', ($, { thread, sequence }) => {
  const { model, queries } = $
  const { rooms } = model
  const member = listedThread(queries.workspace, thread)
  const question = { thread, sequence }

  if (
    rooms.answering ||
    !member ||
    !openRoomQuestion({ ...model, rooms: { ...rooms, question } }, member)
  ) {
    return model
  }

  switch (roomQuestionOwner(model, member, question, queries.thread)) {
    case 'Thread':
      return $.run(HtmlCommand.focus(QuestionForm, () => Component.noop))
    case 'Submitting':
      return model
    case 'Panel':
      return $.evolve({
        rooms: { ...rooms, question: namesQuestion(model, question) ? 'None' : question },
      })
  }
})

const submitted = AppDef.update('SubmittedRoomAnswer', ($, message) => {
  const { rooms } = $.model
  const { thread, toolCallId } = message
  const { memberQuestion } = $.queries

  if (
    rooms.answering ||
    !visibleAnswer($, message) ||
    !AsyncResult.isSuccess(memberQuestion) ||
    memberQuestion.value.toolCallId !== toolCallId
  ) {
    return $.model
  }

  return $.evolve({ rooms: { ...rooms, answering: { thread, toolCallId } } })
})

const withoutAnswer = ({ answerDrafts }: AppModel, { thread, toolCallId }: Answer) =>
  answerDrafts[thread]?.toolCallId === toolCallId
    ? Record.remove(answerDrafts, thread)
    : answerDrafts

const settled = AppDef.update('SettledRoomAnswer', ($, message) => {
  const { model, queries } = $
  const { question } = model.rooms

  if (!matchesAnswer(model, message) || !visibleAnswer($, message)) {
    return model
  }

  if (message.accepted) {
    return $.evolve({ answerDrafts: withoutAnswer(model, message) })
  }

  const released = $.evolve({ rooms: { ...model.rooms, answering: null } })
  const { memberQuestion } = queries

  return typeof question !== 'string' &&
    AsyncResult.isSuccess(memberQuestion) &&
    memberQuestion.value.team !== undefined
    ? released.run(retryQuestion.make(question))
    : released
})

const lostAnswer = AppDef.update('LostRoomAnswer', ($, message) => {
  const { model, queries } = $
  const { question } = model.rooms
  const member = listedThread(queries.workspace, message.thread)

  if (
    !matchesAnswer(model, message) ||
    member?.status !== 'Waiting' ||
    openRoomQuestion(model, member)
  ) {
    return model
  }

  if (typeof question !== 'string' && member.alert?.sequence !== question.sequence) {
    return model
  }

  return $.evolve({ rooms: { ...model.rooms, answering: null, question: 'First' } })
})

const focusNext = ($: Update) =>
  roomMemberRows(shownMembers($)).first
    ? HtmlCommand.focus(RoomQuestionRow, () => Component.noop)
    : HtmlCommand.focus(RoomHeading, () => Component.noop)

const lostQuestion = AppDef.update('LostRoomQuestion', ($, question) => {
  const { model, queries } = $
  const { rooms, workerPanel } = model
  const member = listedThread(queries.workspace, question.thread)

  if (!namesQuestion(model, question) || (member && openRoomQuestion(model, member))) {
    return model
  }

  const answer = shownMembers($).some(({ id }) => id === question.thread) ? rooms.answering : null
  const focused = workerPanel.focusedRow === questionRowKey(question)

  const next = $.evolve({
    rooms: { ...rooms, question: 'First', answering: null },
    ...(focused && { workerPanel: { ...workerPanel, focusedRow: null } }),
    ...(answer && { answerDrafts: withoutAnswer(model, answer) }),
  })

  return onScreenRoom(model) && (focused || answer) ? next.run(focusNext($)) : next
})

export const roomQuestionUpdates = {
  OpenedRoomQuestion: opened,
  ToggledRoomQuestion: toggled,
  ToggledRoomMembers: AppDef.update('ToggledRoomMembers', ($) =>
    $.evolve({
      rooms: { ...$.model.rooms, unfolded: !membersExpanded($.model, shownMembers($).length) },
    }),
  ),
  ToggledRoomFinished: AppDef.update('ToggledRoomFinished', ($) =>
    $.evolve({ rooms: { ...$.model.rooms, finished: !$.model.rooms.finished } }),
  ),
  SubmittedRoomAnswer: submitted,
  SettledRoomAnswer: settled,
  LostRoomAnswer: lostAnswer,
  LostThreadAnswer: AppDef.update('LostThreadAnswer', ($, { thread, toolCallId }) => {
    const lost = lostThreadAnswer($.model, $.queries)

    return lost?.thread === thread && lost.toolCallId === toolCallId
      ? $.evolve({ rooms: { ...$.model.rooms, threadAnswer: null } })
      : $.model
  }),
  LostRoomQuestion: lostQuestion,
}
