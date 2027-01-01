import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { InputId, ThreadId } from './ids.ts'
import { inputContent, SubmitThreadInput } from './thread-input.ts'
import { ThreadTitle } from './thread-organization.ts'
import { ThreadSettings } from './thread-settings.ts'
import { WorkspaceError } from './workspace-error.ts'

const conversation = { conversation: ThreadId }

export const AddParticipant = Schema.Struct({
  ...conversation,
  id: ThreadId.check(Schema.isUUID()),
  title: ThreadTitle,
  ...ThreadSettings.fields,
  account: Schema.optionalKey(Schema.NonEmptyString),
})

export type AddParticipant = typeof AddParticipant.Type

const destination = {
  participant: ThreadId,
  inputId: SubmitThreadInput.fields.inputId,
}

const ShareParticipantAnswer = Schema.Struct({ ...conversation, ...destination })

export type ShareParticipantAnswer = typeof ShareParticipantAnswer.Type

const directed = {
  ...destination,
  text: SubmitThreadInput.fields.text,
}

const MessageParticipant = Schema.Struct({ ...conversation, ...directed }).check(inputContent)

export type MessageParticipant = typeof MessageParticipant.Type

const ParticipantMessage = Schema.Struct({
  ...directed,
  at: Schema.Natural,
  state: Schema.Literals([
    'Queued',
    'Running',
    'Waiting',
    'Completed',
    'Failed',
    'Cancelled',
    'Paused',
    'TakenOver',
  ]),
  answer: Schema.optionalKey(Schema.NonEmptyString),
  shared: Schema.optionalKey(Schema.Literal(true)),
})

export type ParticipantMessage = typeof ParticipantMessage.Type

const ParticipantView = Schema.Struct({
  ...conversation,
  origin: Schema.optionalKey(ThreadId),
  participants: Schema.Array(ThreadId),
  messages: Schema.Array(ParticipantMessage),
  collaboration: Schema.Boolean,
})

export type ParticipantView = typeof ParticipantView.Type

export const participantRpcs = [
  Rpc.make('AddParticipant', {
    payload: AddParticipant,
    success: ThreadId,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('MessageParticipant', {
    payload: MessageParticipant,
    success: InputId,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('ShareParticipantAnswer', {
    payload: ShareParticipantAnswer,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
]

export const watchParticipants = Rpc.make('WatchParticipants', {
  payload: { ...conversation, rosterOnly: Schema.optionalKey(Schema.Literal(true)) },
  success: ParticipantView,
  error: WorkspaceError,
  stream: true,
})
