import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { hasInputContent, SubmitThreadInput } from './thread-input.ts'
import { ThreadSettings } from './thread-settings.ts'
import { WorkspaceError } from './workspace-error.ts'

export const sideChatsHeader = 'x-harness-side-chats'

export const SideChatAccess = Schema.Literals(['ReadOnly', 'Edits'])

export type SideChatAccess = typeof SideChatAccess.Type

export const SideChat = Schema.Struct({
  access: SideChatAccess,
  finishedAt: Schema.optionalKey(Schema.Natural),
})

export type SideChat = typeof SideChat.Type

export const StartSideChat = Schema.Struct({
  parent: ThreadId,
  id: ThreadId.check(Schema.isMaxLength(100)),
  inputId: SubmitThreadInput.fields.inputId,
  text: SubmitThreadInput.fields.text,
  attachmentIds: SubmitThreadInput.fields.attachmentIds,
  mentions: SubmitThreadInput.fields.mentions,
  access: SideChatAccess,
  ...ThreadSettings.fields,
  account: Schema.optionalKey(Schema.NonEmptyString),
}).check(
  Schema.makeFilter(
    ({ text, attachmentIds }) =>
      hasInputContent(text, attachmentIds?.length ?? 0) || {
        path: ['text'],
        issue: 'Provide text or at least one attachment.',
      },
  ),
)

export type StartSideChat = typeof StartSideChat.Type

export const SideChatChange = Schema.TaggedUnion({
  Finish: {},
  Reopen: {},
  SetAccess: { access: SideChatAccess },
  OpenAsThread: {},
})

export type SideChatChange = typeof SideChatChange.Type

export const ChangeSideChat = Schema.Struct({ id: ThreadId, change: SideChatChange })

export type ChangeSideChat = typeof ChangeSideChat.Type

export const sideChatRpcs = [
  Rpc.make('StartSideChat', { payload: StartSideChat, success: ThreadId, error: WorkspaceError }),
  Rpc.make('ChangeSideChat', { payload: ChangeSideChat, error: WorkspaceError }),
  Rpc.make('DeleteSideChat', { payload: { id: ThreadId }, error: WorkspaceError }),
] as const
