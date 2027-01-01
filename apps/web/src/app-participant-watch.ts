import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { listedThread, selectedId } from './app-queries.ts'
import { isComposing } from './app-sheet.ts'
import type { AppScope, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { participantDraft, participantsOf } from './workspace/participants.ts'
import { ParticipantWatch } from './workspace/services/ParticipantWatch.ts'
import { hostsSideChats } from './workspace/side-chats.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

export const hostsParticipants = (
  workspace: WorkspaceResult,
  { archives }: Pick<AppModel, 'archives'>,
  id: ThreadId,
) => {
  const thread = listedThread(workspace, id)

  return (
    thread !== undefined && thread.archivedAt === undefined && hostsSideChats(thread, archives[id])
  )
}

const watchedConversation = ({ model, props, queries: { workspace } }: AppScope) => {
  const id = selectedId(workspace, model, props.selected)

  if (
    id === undefined ||
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.preview ||
    isComposing(workspace, model.composing, id)
  ) {
    return undefined
  }

  return hostsParticipants(workspace, model, id) ? id : undefined
}

export const participantSubscription = (scope: AppScope) => {
  const id = watchedConversation(scope)

  return (
    id !== undefined &&
    Subscription.make('participants', id, (conversation) =>
      Stream.unwrap(Effect.map(ParticipantWatch, (watch) => watch(conversation))).pipe(
        Stream.map((view) => AppMessage.ReceivedParticipants({ conversation, view })),
        Stream.catch(() =>
          Stream.make(AppMessage.ReceivedParticipants({ conversation, view: null })),
        ),
        Stream.prepend([AppMessage.StartedParticipantWatch()]),
      ),
    )
  )
}

export const participantScope = (
  model: AppModel,
  workspace: WorkspaceResult,
  conversation: ThreadId,
) => {
  const { watched, shares } = model.participants
  const view = watched?.conversation === conversation ? watched.view : null

  if (
    view === null ||
    !AsyncResult.isSuccess(workspace) ||
    !hostsParticipants(workspace, model, conversation)
  ) {
    return undefined
  }

  const { threads } = workspace.value
  const draft = participantDraft(model.participants, conversation)

  return {
    conversation,
    title: threads.find(({ id }) => id === conversation)?.title ?? 'this thread',
    view,
    draft,
    shares,
    participants: participantsOf(view, draft, threads),
    live: connectedWorkspace(workspace) !== undefined && !view.reconnecting,
  }
}

export type ParticipantScope = NonNullable<ReturnType<typeof participantScope>>
