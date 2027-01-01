import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { WatchedParticipants } from './services/ParticipantWatch.ts'
import { PickedSettings } from './side-chat-messages.ts'

const conversation = { conversation: ThreadId }

const { reason } = WorkspaceError.fields

export const participantMessages = {
  OpenedParticipants: { ...conversation, id: ThreadId },
  OpenedParticipantForm: { ...conversation, id: ThreadId },
  EditedParticipantTitle: { ...conversation, title: Schema.String },
  PickedParticipantSettings: { ...conversation, settings: PickedSettings },
  CancelledParticipant: conversation,
  SubmittedParticipant: conversation,
  SavedParticipantForm: { ...conversation, id: ThreadId, saved: Schema.Boolean },
  AddedParticipant: { ...conversation, id: ThreadId, participant: ThreadId },
  RefusedParticipant: { ...conversation, id: ThreadId, reason, next: ThreadId },
  PickedRecipient: { ...conversation, participant: ThreadId },
  EditedParticipantText: { ...conversation, text: Schema.String },
  SubmittedParticipantMessage: { ...conversation, inputId: InputId },
  RetriedParticipantMessage: { ...conversation, inputId: InputId },
  ReopenedParticipantMessage: { ...conversation, inputId: InputId },
  SavedParticipantMessage: { ...conversation, inputId: InputId, saved: Schema.Boolean },
  AcceptedParticipantMessage: { ...conversation, inputId: InputId },
  RefusedParticipantMessage: { ...conversation, inputId: InputId, reason },
  RequestedAnswerShare: { ...conversation, participant: ThreadId, inputId: InputId },
  SettledAnswerShare: {
    ...conversation,
    participant: ThreadId,
    inputId: InputId,
    error: Schema.NullOr(reason),
  },
  StartedParticipantWatch: {},
  ReceivedParticipants: { ...conversation, view: Schema.NullOr(WatchedParticipants) },
  ElapsedParticipantSaveDelay: {},
  SettledParticipantSave: { ...conversation, saved: Schema.Boolean },
}
