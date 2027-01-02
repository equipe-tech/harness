import type { InputId } from '@harness/contracts/ids'
import { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Record, Schema, Struct } from 'effect'

import type { GroupDraft, NewChatDraft } from './new-chat-draft.ts'
import { hasParent } from './thread-summary.ts'
import { isUserMessage } from './turns.ts'

type Reason = WorkspaceError['reason']

type ChatFailure = { readonly inputId: InputId; readonly reason: Reason }

type Drafts = {
  readonly newChatDraft: NewChatDraft | null
  readonly newChatFailure: ChatFailure | null
  readonly groupDrafts: Readonly<Record<string, typeof GroupDraft.Type>>
  readonly creating: InputId | null
}

type PendingStart = {
  readonly key: string | null
  readonly request: CreateThread
  readonly failure: Reason | null
}

export const chatFailure = (draft: NewChatDraft | null, failure: ChatFailure | null) =>
  failure !== null && draft?.submitted?.inputId === failure.inputId ? failure.reason : null

type NormalDraft = {
  readonly newChatDraft: NewChatDraft | null
  readonly chatProject: string | null
}

export const showsNormalDraft = ({ newChatDraft, chatProject }: NormalDraft) =>
  newChatDraft !== null && (chatProject === null || chatProject === newChatDraft.project)

export const pendingStarts = ({
  newChatDraft,
  newChatFailure,
  groupDrafts,
  creating,
}: Drafts): ReadonlyArray<PendingStart> => {
  const pending = (
    key: string | null,
    draft: NewChatDraft | null,
    failure: Reason | null,
  ): ReadonlyArray<PendingStart> => {
    const request = draft?.submitted

    return request &&
      request.inputId !== creating &&
      (failure !== null || request.remoteProject !== undefined)
      ? [{ key, request, failure }]
      : []
  }

  return [
    ...pending(null, newChatDraft, chatFailure(newChatDraft, newChatFailure)),
    ...Record.toEntries(groupDrafts).flatMap(([key, { draft, error }]) =>
      pending(key, draft, error),
    ),
  ]
}

const sameRequest = Schema.toEquivalence(CreateThread)

const withoutDelivery = (request: CreateThread): CreateThread =>
  Struct.omit(request, ['background'])

export const confirmsStart = (
  thread: ThreadDetail & { readonly incomplete?: true },
  request: CreateThread,
) => {
  if (hasParent(thread) || thread.incomplete) {
    return false
  }

  if (thread.startup) {
    return sameRequest(withoutDelivery(thread.startup.request), withoutDelivery(request))
  }

  const first = thread.timeline.find(isUserMessage)

  return (
    thread.project === request.project &&
    thread.group?.id === request.group &&
    first?.inputId === request.inputId &&
    first.text === request.text
  )
}
