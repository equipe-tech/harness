import { AssistantCitation } from '@harness/contracts/assistant-citation'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { SideChatChange } from '@harness/contracts/side-chat'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { SideStart } from './side-start.ts'
import { ComposerOwner } from './worker-panel.ts'

const error = Schema.NullOr(WorkspaceError.fields.reason)

const { model, thinking, speed, account, provider, imageInput } = SideStart.fields

export const PickedSettings = Schema.Struct({
  model,
  thinking,
  speed,
  account,
  provider,
  imageInput,
})

export const sideChatMessages = {
  RequestedSideChat: { parent: ThreadId, citation: Schema.optionalKey(AssistantCitation) },
  StartedSideChat: {
    parent: ThreadId,
    id: ThreadId,
    citation: Schema.optionalKey(AssistantCitation),
    asked: Schema.optionalKey(InputId),
  },
  OpenedSideChat: { id: ThreadId },
  OpenedSideChats: {},
  FollowedSideChat: { id: ThreadId },
  FocusedChat: { composer: ComposerOwner },
  SwitchedChat: {},
  PickedSideSettings: { id: ThreadId, settings: PickedSettings },
  RequestedSideChange: { id: ThreadId, change: SideChatChange },
  SettledSideChange: { id: ThreadId, error },
  ListedPromotedThread: { id: ThreadId },
  RequestedSideDeletion: { id: ThreadId },
  ClosedSideDeletion: {},
  ConfirmedSideDeletion: {},
  SettledSideDeletion: { id: ThreadId, error },
  DiscardedSideChat: { id: ThreadId },
  AddedSideChat: { id: ThreadId },
  ListedSideChat: { id: ThreadId },
  ResumedSideChat: { id: ThreadId, inputId: InputId },
  LostSideChat: { id: ThreadId },
  MissedSideChat: { id: ThreadId },
}
