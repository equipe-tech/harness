import type { InputId } from '@harness/contracts/ids'
import type { Checkout, NewChat } from '@harness/contracts/workspace-rpc'

import { attachmentIds } from './attachment-draft.ts'
import { submittedMentions } from './image-chips.ts'
import { newChatModel, retriedCreate } from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'

export const newChatSubmission = (
  newInputId: InputId,
  draft: NewChatModel,
  data: NewChat,
  project: string,
  checkout: Checkout,
) => {
  const { model, thinking, speed, account } = newChatModel(data, draft)

  const mentions = submittedMentions(draft)

  return retriedCreate(draft.submitted, {
    inputId: newInputId,
    text: draft.message.text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
    project,
    ...(draft.group !== undefined && { group: draft.group }),
    checkout,
    model,
    thinking,
    speed,
    ...(account !== null && { account }),
  })
}
