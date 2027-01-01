import type { InputId } from '@harness/contracts/ids'
import type { Checkout, NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'

import { attachmentIds } from './attachment-draft.ts'
import { submittedMentions } from './image-chips.ts'
import { newChatModel, retriedCreate } from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'

const originalRequest = ({ restored, submitted, group }: NewChatModel, project: string) =>
  restored && submitted?.remoteProject && submitted.project === project && submitted.group === group
    ? submitted
    : undefined

export const newChatSubmission = (
  newInputId: InputId,
  draft: NewChatModel,
  data: NewChat,
  project: string,
  checkout: Checkout,
  remoteProject?: ProjectCheckout['remoteProject'],
) => {
  const retained = remoteProject && originalRequest(draft, project)

  if (retained) {
    return retained
  }

  const { model, thinking, speed, account } = newChatModel(data, draft)

  const mentions = submittedMentions(draft)

  return retriedCreate(draft.submitted, {
    inputId: newInputId,
    text: draft.message.text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
    project,
    ...(remoteProject && { remoteProject, background: true }),
    ...(draft.group !== undefined && { group: draft.group }),
    checkout,
    model,
    thinking,
    speed,
    ...(account !== null && { account }),
  })
}
