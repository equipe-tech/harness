import { ThreadId } from '@harness/contracts/ids'
import { ChangeSideChat, StartSideChat } from '@harness/contracts/side-chat'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command } from 'effect/ui'

import { rejectsReference } from './mention-support.ts'
import { requireServerSupport, WorkspaceClient } from './services/WorkspaceClient.ts'
import type { SideStart } from './side-start.ts'

class BeginSideChat extends Command.Service<BeginSideChat>()('workspace/BeginSideChat', {
  args: StartSideChat.fields,
  success: ThreadId,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        requireServerSupport(client.StartSideChat(request), (defect) =>
          rejectsReference(defect, request.mentions),
        ),
    ),
  )
}

export class UpdateSideChat extends Command.Service<UpdateSideChat>()('workspace/UpdateSideChat', {
  args: ChangeSideChat.fields,
  error: WorkspaceError,
  mode: 'queue',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.ChangeSideChat(request)),
    ),
  )
}

export class RemoveSideChat extends Command.Service<RemoveSideChat>()('workspace/RemoveSideChat', {
  args: { id: ThreadId },
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.DeleteSideChat(request)),
    ),
  )
}

export const sideChatLayers = [
  BeginSideChat.layer,
  UpdateSideChat.layer,
  RemoveSideChat.layer,
] as const

export const beginSideChat = (
  { id, inputId, text, attachmentIds, mentions }: SubmitThreadInput,
  { parent, access, model, thinking, speed, account }: SideStart,
) =>
  BeginSideChat.make({
    parent,
    id,
    inputId,
    text,
    ...(attachmentIds && { attachmentIds }),
    ...(mentions && { mentions }),
    access,
    model,
    thinking,
    speed,
    ...(account && { account }),
  })
