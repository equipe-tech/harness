import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { failureCopy } from './workspace/new-chat-state.ts'
import type { PendingMessage } from './workspace/thread-draft.ts'
import { preparation, startingConversation } from './workspace/workspace-notice.ts'

const promptText = (
  request: CreateThread | undefined,
  pending: typeof PendingMessage.Type | undefined,
) => {
  if (request === undefined) {
    return pending?.text
  }

  if (request.text.trim() !== '') {
    return request.text
  }

  return pending?.inputId === request.inputId ? pending.text : 'Image attachment'
}

export const threadStartup = (
  h: H,
  { id, startup }: ThreadDetail,
  retries: AppModel['startupRetries'],
  pending: typeof PendingMessage.Type | undefined,
  live: boolean,
) => {
  const text = promptText(startup?.request, pending)
  const retry = retries[id]

  if (startup?.failure === undefined || retry === 'Sending') {
    return startingConversation(h, text, preparation(startup?.request))
  }

  return startingConversation(h, text, {
    failure: failureCopy[retry ?? startup.failure],
    retry: live ? AppMessage.RetriedStartup({ id, inputId: startup.request.inputId }) : undefined,
    remove: live ? AppMessage.RequestedDelete({ id }) : undefined,
  })
}
