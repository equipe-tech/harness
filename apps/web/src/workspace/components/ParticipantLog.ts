import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ParticipantMessage } from '@harness/contracts/participants'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import type { ParticipantScope } from '../../app-participant-watch.ts'
import type { RoomPart } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import {
  collaborationOff,
  deniedText,
  messageFailureText,
  messageState,
  shareFailureText,
} from '../participant-text.ts'
import { participantTitle, shareKey } from '../participants.ts'
import type { AnswerShare, OutgoingMessage, Participant } from '../participants.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { messageTime } from './MessageTime.ts'
import { roomPostBody } from './RoomPostRow.ts'
import { threadAnchor } from './ThreadLink.ts'
import { PromptFolds } from './UserMessage.ts'

type Participants = ReadonlyArray<Participant>

const small = buttonClass({ variant: 'secondary', size: 'xs' })

const pick = (id: ThreadId) => AppMessage.PickedThread({ id })

const threadLink = (h: H, participants: Participants, id: ThreadId) =>
  threadAnchor(h, id, pick(id)).children(participantTitle(participants, id))

const promptText = (h: H, inputId: InputId, text: string) =>
  roomPostBody(h, inputId, text, undefined, 'Copy message')

const answerText = (h: H, participant: ThreadId, inputId: InputId, answer: string) =>
  messageMarkdown(
    h,
    participant,
    `participant-${inputId}`,
    answer,
    `participant-${inputId}`,
    'UnlistedAgent',
    ({ id }) => pick(id),
  )

const directed = (
  h: H,
  participants: Participants,
  { participant, inputId, text }: Pick<OutgoingMessage, 'participant' | 'inputId' | 'text'>,
  at?: number,
) => [
  h.div
    .class('room-by')
    .children(
      h.span.children(h.strong.children('You'), ' to ', threadLink(h, participants, participant)),
      at !== undefined && at > 0 && messageTime(h, at),
    ),
  h.lazy(promptText, inputId, text),
]

const entry = (h: H, inputId: InputId, label: string) =>
  h.li.key(inputId).class('room-post').attr('aria-label', label)

const shareLabels: Record<AnswerShare['status'] | 'Ready', (title: string) => string> = {
  Ready: (title) => `Share with ${title}`,
  Sharing: () => 'Sharing…',
  Shared: (title) => `Shared with ${title}`,
  Failed: () => 'Try again',
}

export const collaborationHint = ({ live, view }: Pick<ParticipantScope, 'live' | 'view'>) => {
  if (!live) {
    return 'Waiting for the connection'
  }

  return view.collaboration ? undefined : collaborationOff
}

const shareState = (
  { conversation, shares }: ParticipantScope,
  { participant, inputId, shared }: ParticipantMessage,
) =>
  shared
    ? { status: 'Shared' as const, reason: null }
    : (shares[shareKey(conversation, { participant, inputId })] ?? {
        status: 'Ready' as const,
        reason: null,
      })

const shareAnswer = (h: H, scope: ParticipantScope, message: ParticipantMessage) => {
  const { conversation, title } = scope
  const { participant, inputId } = message
  const { status, reason } = shareState(scope, message)
  const shared = status === 'Shared'
  const hint = shared ? undefined : collaborationHint(scope)
  const label = shareLabels[status](title)
  const inert = shared || status === 'Sharing' || hint !== undefined

  return h.div.class('participant-share').children(
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attrs({
        type: 'button',
        'aria-disabled': inert ? 'true' : undefined,
        ...describedHint(hint),
      })
      .on('click', () =>
        shared
          ? undefined
          : AppMessage.RequestedAnswerShare({ conversation, participant, inputId }),
      )
      .children(shared && icon(h, 'check'), h.span.class('truncate').children(label)),
    h.span
      .class('visually-hidden')
      .attr('role', 'status')
      .children(shared && label),
    reason &&
      h.span
        .attr('role', 'alert')
        .children(
          reason === 'Unauthorized'
            ? deniedText(scope.view.collaboration)
            : shareFailureText(reason, title),
        ),
  )
}

const reply = (h: H, scope: ParticipantScope, message: ParticipantMessage): RoomPart => {
  const { participant, inputId, state, answer } = message
  const { participants } = scope
  const { label, status } = messageState[state]

  return h.div
    .class('participant-reply')
    .children(
      h.div
        .class('room-by')
        .children(
          h.strong.children(threadLink(h, participants, participant)),
          answer === undefined &&
            h.span.class('participant-state').children(threadStatus(h, status), label),
        ),
      answer !== undefined && h.lazy(answerText, participant, inputId, answer),
      answer !== undefined && shareAnswer(h, scope, message),
    )
}

const sentMessage = (h: H, scope: ParticipantScope, message: ParticipantMessage) =>
  entry(
    h,
    message.inputId,
    `You to ${participantTitle(scope.participants, message.participant)}`,
  ).children(directed(h, scope.participants, message, message.at), reply(h, scope, message))

const outgoingMessage = (
  h: H,
  { conversation, participants, draft, live, view }: ParticipantScope,
  outgoing: OutgoingMessage,
) => {
  const { participant, inputId, status, reason, unconfirmed } = outgoing
  const title = participantTitle(participants, participant)
  const offline = live ? undefined : 'Waiting for the connection'

  const occupied =
    draft.text.trim() !== '' && draft.target !== participant
      ? 'Send or clear your current message first'
      : undefined

  return entry(h, inputId, `You to ${title}`).children(
    directed(h, participants, outgoing),
    h.div.class('room-sent').children(
      status !== 'Failed' || reason === null
        ? 'Sending…'
        : [
            h.span
              .attr('role', 'alert')
              .children(
                reason === 'Unauthorized'
                  ? deniedText(view.collaboration)
                  : messageFailureText(reason, title),
              ),
            h.div.class('room-post-actions').children(
              h.button
                .class(small)
                .attrs({ type: 'button', ...describedHint(offline) })
                .disabled(offline !== undefined)
                .on('click', AppMessage.RetriedParticipantMessage({ conversation, inputId }))
                .children('Try again'),
              !unconfirmed &&
                h.button
                  .class(small)
                  .attrs({ type: 'button', ...describedHint(occupied) })
                  .disabled(occupied !== undefined)
                  .on('click', AppMessage.ReopenedParticipantMessage({ conversation, inputId }))
                  .children('Edit'),
            ),
          ],
    ),
  )
}

export const participantLog = (h: H, scope: ParticipantScope): RoomPart => {
  const { view, draft, participants } = scope
  const { outgoing, accepted } = draft
  const saved = new Set(view.messages.map(({ inputId }) => inputId))

  return h.div
    .class('participant-log')
    .attrs({ role: 'region', 'aria-label': 'Messages with participants', tabindex: '0' })
    .children(
      view.rosterOnly &&
        h.div
          .class('room-loading')
          .attrs({ role: 'progressbar', 'aria-label': 'Loading messages' }),
      PromptFolds(h, {
        key: scope.conversation,
        view: () =>
          h.ul.class('participant-messages').children(
            view.messages.map((message) => sentMessage(h, scope, message)),
            accepted
              .filter(({ inputId }) => !saved.has(inputId))
              .map((message) =>
                entry(
                  h,
                  message.inputId,
                  `You to ${participantTitle(participants, message.participant)}`,
                ).children(
                  directed(h, participants, message),
                  h.div.class('room-sent').children(messageState.Queued.label),
                ),
              ),
            outgoing && !saved.has(outgoing.inputId) && outgoingMessage(h, scope, outgoing),
          ),
      }),
    )
}
