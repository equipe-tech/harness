import { InputId, ThreadId } from '@harness/contracts/ids'
import { AddParticipant } from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { SaveParticipantDraft } from './saved-participant-drafts.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'

export class CreateParticipant extends Command.Service<CreateParticipant>()(
  'workspace/CreateParticipant',
  { args: AddParticipant.fields, success: ThreadId, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.AddParticipant(request)),
    ),
  )
}

export class DirectParticipant extends Command.Service<DirectParticipant>()(
  'workspace/DirectParticipant',
  {
    args: { conversation: ThreadId, participant: ThreadId, inputId: InputId, text: Schema.String },
    success: InputId,
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.MessageParticipant(request)),
    ),
  )
}

export class ShareAnswer extends Command.Service<ShareAnswer>()('workspace/ShareAnswer', {
  args: { conversation: ThreadId, participant: ThreadId, inputId: InputId },
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.ShareParticipantAnswer(request)),
    ),
  )
}

export const participantLayers = [
  ShareAnswer.layer,
  CreateParticipant.layer,
  DirectParticipant.layer,
  SaveParticipantDraft.layer,
] as const
