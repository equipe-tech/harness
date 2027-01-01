import { InputId, ThreadId } from '@harness/contracts/ids'
import { writtenReferences } from '@harness/contracts/mention'
import { AddParticipant } from '@harness/contracts/participants'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { WatchedParticipants } from './services/ParticipantWatch.ts'
import { PickedSettings } from './side-chat-messages.ts'
import { isRunning, keepsRunOpen } from './thread-summary.ts'

const attempt = {
  status: Schema.Literals(['Saving', 'Sending', 'Failed']),
  reason: Schema.NullOr(WorkspaceError.fields.reason),
  unconfirmed: Schema.Boolean,
}

export const ParticipantForm = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  settings: PickedSettings,
  ...attempt,
  status: Schema.Literals(['Editing', ...attempt.status.literals]),
  keepsTarget: Schema.Boolean,
})

export type ParticipantForm = typeof ParticipantForm.Type

const DirectedMessage = Schema.Struct({
  participant: ThreadId,
  inputId: InputId,
  text: Schema.String,
})

export const OutgoingMessage = Schema.Struct({ ...DirectedMessage.fields, ...attempt })

export type OutgoingMessage = typeof OutgoingMessage.Type

export const ParticipantDraft = Schema.Struct({
  text: Schema.String,
  target: Schema.NullOr(ThreadId),
  form: Schema.NullOr(ParticipantForm),
  outgoing: Schema.NullOr(OutgoingMessage),
  added: Schema.Array(Schema.Struct({ id: ThreadId, title: Schema.String })),
  accepted: Schema.Array(DirectedMessage),
})

export type ParticipantDraft = typeof ParticipantDraft.Type

export const blankParticipantDraft: ParticipantDraft = {
  text: '',
  target: null,
  form: null,
  outgoing: null,
  added: [],
  accepted: [],
}

const AnswerShare = Schema.Struct({
  status: Schema.Literals(['Sharing', 'Shared', 'Failed']),
  reason: Schema.NullOr(WorkspaceError.fields.reason),
})

export type AnswerShare = typeof AnswerShare.Type

export const shareKey = (
  conversation: ThreadId,
  { participant, inputId }: Pick<OutgoingMessage, 'participant' | 'inputId'>,
) => JSON.stringify([conversation, participant, inputId])

const ParticipantSnapshot = Schema.Struct({
  conversation: ThreadId,
  view: Schema.NullOr(WatchedParticipants),
})

export const ParticipantPanel = Schema.Struct({
  watched: Schema.NullOr(ParticipantSnapshot),
  drafts: Schema.Record(Schema.String, ParticipantDraft),
  shares: Schema.Record(Schema.String, AnswerShare),
  unsaved: Schema.Array(ThreadId),
  saving: Schema.Natural,
  failedSaves: Schema.Array(ThreadId),
})

export type ParticipantPanel = typeof ParticipantPanel.Type

export const initialParticipants = (drafts: ParticipantPanel['drafts']): ParticipantPanel => ({
  watched: null,
  drafts,
  shares: {},
  unsaved: [],
  saving: 0,
  failedSaves: [],
})

export const participantDraft = ({ drafts }: ParticipantPanel, conversation: ThreadId) =>
  drafts[conversation] ?? blankParticipantDraft

export type Participant = {
  readonly id: ThreadId
  readonly title: string
  readonly summary: ThreadSummary | undefined
}

const unavailableTitle = 'Unavailable thread'

const rank = ({ summary }: Participant) => summary?.position ?? Number.MAX_SAFE_INTEGER

export const participantsOf = (
  { participants }: WatchedParticipants,
  { added }: ParticipantDraft,
  threads: ReadonlyArray<ThreadSummary>,
): ReadonlyArray<Participant> => {
  const titles = new Map(added.map(({ id, title }) => [id, title]))
  const summaries = new Map(threads.map((thread) => [thread.id, thread]))

  return [...new Set([...participants, ...titles.keys()])]
    .map((id) => {
      const summary = summaries.get(id)

      return { id, summary, title: summary?.title ?? titles.get(id) ?? unavailableTitle }
    })
    .sort((left, right) => rank(left) - rank(right))
}

export const participantTitle = (participants: ReadonlyArray<Participant>, id: ThreadId) =>
  participants.find((participant) => participant.id === id)?.title ?? unavailableTitle

export const recipientOf = (
  participants: ReadonlyArray<Participant>,
  { target }: Pick<ParticipantDraft, 'target'>,
) => {
  if (target !== null) {
    return participants.find(({ id }) => id === target)
  }

  return participants.length === 1 ? participants[0] : undefined
}

export type RecipientBlock = 'Question' | 'Working' | 'Waiting' | 'Paused'

const threadBlock = (thread: ThreadSummary): RecipientBlock | undefined => {
  if (thread.status === 'Waiting') {
    return 'Question'
  }

  if (isRunning(thread) || thread.starting) {
    return 'Working'
  }

  if (thread.waitingFor !== undefined) {
    return 'Waiting'
  }

  return keepsRunOpen(thread) ? 'Paused' : undefined
}

export const recipientBlock = (
  { id, summary }: Participant,
  { messages }: WatchedParticipants,
  { accepted }: Pick<ParticipantDraft, 'accepted'>,
): RecipientBlock | undefined => {
  const block = summary && threadBlock(summary)

  if (block) {
    return block
  }

  const open =
    accepted.some(({ participant }) => participant === id) ||
    messages.some(
      ({ participant, state }) =>
        participant === id && (state === 'Queued' || state === 'Running' || state === 'Waiting'),
    )

  return open ? 'Working' : undefined
}

export type TextProblem = 'Empty' | 'TooLong' | 'Reference'

export const textProblem = (text: string): TextProblem | undefined => {
  if (text.trim() === '') {
    return 'Empty'
  }

  if (text.length > threadInputLength) {
    return 'TooLong'
  }

  return writtenReferences(text).length > 0 ? 'Reference' : undefined
}

const suggestedTitle = (participants: ReadonlyArray<Participant>) => {
  const taken = new Set(participants.map(({ title }) => title))
  let number = 1

  while (taken.has(`Participant ${number}`)) {
    number += 1
  }

  return `Participant ${number}`
}

const validTitle = Schema.is(AddParticipant.fields.title)

export const formTitle = ({ title }: Pick<ParticipantForm, 'title'>) => {
  const trimmed = title.trim()

  return validTitle(trimmed) ? trimmed : undefined
}

export const formLocked = ({ status, unconfirmed }: ParticipantForm) =>
  unconfirmed || status === 'Saving' || status === 'Sending'

export const chosenTarget = (
  { form }: Pick<ParticipantDraft, 'form'>,
  target: ParticipantDraft['target'],
): Pick<ParticipantDraft, 'form' | 'target'> => ({
  target,
  form: form && formLocked(form) ? { ...form, keepsTarget: true } : form,
})

export const newParticipantForm = (
  id: ThreadId,
  participants: ReadonlyArray<Participant>,
  { model, thinking, speed, account, provider, imageInput }: ThreadDetail,
): ParticipantForm => ({
  id,
  title: suggestedTitle(participants),
  settings: {
    model,
    thinking,
    speed,
    ...(account && { account }),
    provider,
    imageInput: imageInput === true,
  },
  status: 'Editing',
  reason: null,
  unconfirmed: false,
  keepsTarget: false,
})

export const failedAttempt = (reason: WorkspaceError['reason']) => ({
  status: 'Failed' as const,
  reason,
  unconfirmed: reason === 'Unavailable',
})

export const refusedForm = (
  form: ParticipantForm,
  reason: WorkspaceError['reason'],
  next: ThreadId,
): ParticipantForm =>
  reason === 'NotFound'
    ? { ...form, id: next, status: 'Editing', reason, unconfirmed: false }
    : { ...form, ...failedAttempt(reason) }

export const reopenedText = (outgoing: string, text: string) =>
  text.trim() === '' ? outgoing : `${outgoing}\n\n${text}`

export const joinedTarget = ({ text, target, form }: ParticipantDraft, id: ThreadId) =>
  text.trim() === '' && !form?.keepsTarget ? id : (target ?? id)

export const caughtUpDraft = (
  draft: ParticipantDraft,
  { participants, messages }: WatchedParticipants,
): ParticipantDraft => {
  const { form, outgoing } = draft
  const listed = new Set<string>(participants)
  const saved = new Set<string>(messages.map(({ inputId }) => inputId))
  const joined = form !== null && listed.has(form.id)
  const echoed = outgoing !== null && saved.has(outgoing.inputId)
  const added = draft.added.filter(({ id }) => !listed.has(id))
  const accepted = draft.accepted.filter(({ inputId }) => !saved.has(inputId))

  return joined ||
    echoed ||
    added.length < draft.added.length ||
    accepted.length < draft.accepted.length
    ? {
        ...draft,
        ...(joined && { form: null, target: joinedTarget(draft, form.id) }),
        ...(echoed && { outgoing: null }),
        added,
        accepted,
      }
    : draft
}
