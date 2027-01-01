import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { listedThread, selectedId } from './app-queries.ts'
import { isComposing } from './app-sheet.ts'
import type { AppScope, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { coversThread } from './workspace/inbox.ts'
import { participantDraft, participantsOf } from './workspace/participants.ts'
import type { Participant, ParticipantDraft } from './workspace/participants.ts'
import { ParticipantWatch } from './workspace/services/ParticipantWatch.ts'
import type { WatchedParticipants } from './workspace/services/ParticipantWatch.ts'
import { hostsSideChats } from './workspace/side-chats.ts'
import { shownParticipants } from './workspace/worker-panel.ts'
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

const followsMessages = (model: AppModel, conversation: ThreadId) => {
  const { outgoing, accepted } = participantDraft(model.participants, conversation)

  return (
    outgoing !== null ||
    accepted.length > 0 ||
    (!coversThread(model) && shownParticipants(model.workerPanel) === conversation)
  )
}

const heldView = ({ participants: { watched } }: AppModel, conversation: ThreadId) =>
  watched?.conversation === conversation ? watched.view : null

const participantWatches = (scope: AppScope) => {
  const id = watchedConversation(scope)

  if (id === undefined) {
    return []
  }

  const held = heldView(scope.model, id)

  return [
    Subscription.make('participants', id, () => Stream.make(AppMessage.StartedParticipantWatch())),
    Subscription.make(
      'participant-view',
      [id, !followsMessages(scope.model, id)],
      ([conversation, rosterOnly]) =>
        Stream.unwrap(
          Effect.map(ParticipantWatch, (watch) => watch(conversation, { rosterOnly, held })),
        ).pipe(
          Stream.map((view) => AppMessage.ReceivedParticipants({ conversation, view })),
          Stream.catch(() =>
            Stream.make(AppMessage.ReceivedParticipants({ conversation, view: null })),
          ),
        ),
    ),
  ]
}

export const strayDockThread = ({ model, props, queries: { workspace } }: AppScope) => {
  const owner = shownParticipants(model.workerPanel)
  const id = selectedId(workspace, model, props.selected)

  return owner !== null && owner !== id ? id : undefined
}

export const participantSubscriptions = (scope: AppScope) => {
  const next = strayDockThread(scope)

  return [
    ...participantWatches(scope),
    next !== undefined &&
      Subscription.make('stray-participant-dock', next, (id) =>
        Stream.make(AppMessage.LeftParticipantDock({ id })),
      ),
  ]
}

type Roster = Pick<WatchedParticipants, 'participants'> &
  Pick<ParticipantDraft, 'added'> & { readonly listed: ReadonlyArray<Participant> }

const rosters = new WeakMap<ReadonlyArray<ThreadSummary>, Roster>()

const rosterOf = (
  view: WatchedParticipants,
  draft: ParticipantDraft,
  threads: ReadonlyArray<ThreadSummary>,
) => {
  const { participants } = view
  const { added } = draft
  const last = rosters.get(threads)

  if (last?.participants === participants && last.added === added) {
    return last.listed
  }

  const listed = participantsOf(view, draft, threads)

  rosters.set(threads, { participants, added, listed })

  return listed
}

export const participantScope = (
  model: AppModel,
  workspace: WorkspaceResult,
  conversation: ThreadId,
) => {
  const { shares } = model.participants
  const view = heldView(model, conversation)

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
    participants: rosterOf(view, draft, threads),
    live: connectedWorkspace(workspace) !== undefined && !view.reconnecting,
  }
}

export type ParticipantScope = NonNullable<ReturnType<typeof participantScope>>
