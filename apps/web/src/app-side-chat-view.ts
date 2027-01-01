import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { chatThread, sideRunOpen } from './app-chat-thread.ts'
import type { MentionSources } from './app-commands.ts'
import { deletionTitle, listedThread } from './app-queries.ts'
import { chatDrop, chatView, imageControls, openThread } from './app-sheet.ts'
import type { AppScope, H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { imageDropArea } from './workspace/components/Composer.ts'
import {
  sideChatDeletion,
  sideChatEmpty,
  sideChatHeader,
  sideChatNav,
  sideChatNotice,
} from './workspace/components/SideChats.ts'
import type { SideChatActions } from './workspace/components/SideChats.ts'
import { shownSidePrompt } from './workspace/deletion-prompts.ts'
import { isDisconnected, managesSideChats, startsSideChats } from './workspace/environments.ts'
import { hostsSideChats, sideChatsOf } from './workspace/side-chats.ts'
import type { SideChatEntry } from './workspace/side-chats.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import { isArchived, isSideChat } from './workspace/thread-summary.ts'
import { composerFocus, shownSideChat } from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

type Message = typeof AppMessage.Type

type Queries = {
  readonly workspace: WorkspaceResult
  readonly thread: ThreadResult
  readonly sideChat: ThreadResult
}

const actions: SideChatActions<Message> = {
  opened: (id) => AppMessage.OpenedSideChat({ id }),
  requested: (parent) => AppMessage.RequestedSideChat({ parent }),
  changed: (id, change) => AppMessage.RequestedSideChange({ id, change }),
  added: (id) => AppMessage.AddedSideChat({ id }),
  discarded: (id) => AppMessage.DiscardedSideChat({ id }),
  removed: (id) => AppMessage.RequestedSideDeletion({ id }),
  toggledFinished: AppMessage.ToggledFinished({ list: 'SideChats' }),
  stopped: (id, runId) => AppMessage.RequestedStop({ id, runId }),
  picked: (id) => AppMessage.PickedThread({ id }),
  closedDeletion: AppMessage.ClosedSideDeletion(),
  confirmedDeletion: AppMessage.ConfirmedSideDeletion(),
}

const isAdded = ({ drafts }: AppModel, parent: ThreadId, id: ThreadId) =>
  (drafts[parent] ?? blankDraft).message.mentions.some(
    ({ target }) => target._tag === 'Thread' && target.thread === id,
  )

const shownChat = (
  h: H,
  queries: AppScope['queries'],
  model: AppModel,
  entry: SideChatEntry,
  parent: ThreadId,
  sources: MentionSources,
) => {
  const { workspace } = queries
  const { id, summary } = entry
  const state = { ...model, selected: id, composing: false }
  const thread = chatThread({ model, queries }, id)
  const detail = openThread(thread, id)
  const archived = summary !== undefined && isArchived(summary, model.archives[id])
  const images = thread.waiting || archived ? undefined : imageControls(workspace, detail, state)

  const { area, overlay } = imageDropArea(
    h,
    h.div.key(id).class('side-chat'),
    chatDrop(model, id, images),
  )

  return [
    sideChatHeader(
      h,
      {
        entry,
        archived,
        added: isAdded(model, parent, id),
        runId: detail?.runId,
        busy: sideRunOpen({ model, queries }, id),
        change: model.sideChats.changes[id],
        live: connectedWorkspace(workspace) !== undefined && !isDisconnected(model),
        managed: managesSideChats(model),
      },
      actions,
    ).key(`header-${id}`),
    area.children(
      chatView(h, workspace, thread, state, images, sources, summary, undefined),
      overlay,
    ),
  ]
}

const missing = (h: H, workspace: WorkspaceResult, id: ThreadId) => {
  const row = listedThread(workspace, id)

  return sideChatNotice(h, row === undefined || isSideChat(row) ? undefined : id, actions)
}

const sideFocused = AppMessage.FocusedChat({ composer: 'Side' })

const body = (
  h: H,
  queries: AppScope['queries'],
  entries: ReadonlyArray<SideChatEntry>,
  { id: parent }: ThreadDetail,
  model: AppModel,
  sources: MentionSources,
) => {
  const { workspace } = queries
  const shown = shownSideChat(model.workerPanel)?.id
  const entry = entries.find(({ id }) => id === shown)
  const { owns, claims } = composerFocus(model.workerPanel, 'Side')
  const live = connectedWorkspace(workspace) !== undefined

  const panel = h.section.class('side-chats').attr('aria-label', 'Side chats')

  return (
    !entry || entry.gone || (owns && !claims)
      ? panel
      : panel.on('focusin', sideFocused).on('pointerdown', sideFocused)
  ).children(
    sideChatNav(
      h,
      {
        entries,
        shown,
        parent,
        live: live && startsSideChats(model),
        expanded: model.workerPanel.unfolded.includes('SideChats'),
      },
      actions,
    ),
    entry && shownChat(h, queries, model, entry, parent, sources),
    !entry &&
      (shown === undefined ? sideChatEmpty(h, entries.length) : missing(h, workspace, shown)),
  )
}

export const sideChatDeletionDialog = (h: H, workspace: WorkspaceResult, model: AppModel) => {
  const prompt = shownSidePrompt(model.deletions)

  return sideChatDeletion(h, prompt, deletionTitle(workspace, prompt), actions)
}

export const sideChatsView = (
  h: H,
  queries: Queries,
  coordinator: ThreadDetail,
  model: AppModel,
  sources: MentionSources,
) => {
  if (!AsyncResult.isSuccess(queries.workspace)) {
    return undefined
  }

  const { value } = queries.workspace

  const entries = sideChatsOf(value, model.drafts, model.threadChanges, coordinator.id)

  const offered =
    startsSideChats(model) &&
    !value.preview &&
    hostsSideChats(coordinator, model.archives[coordinator.id])

  return entries.length > 0 || offered
    ? {
        opened: AppMessage.OpenedSideChats(),
        count: entries.filter(({ finished }) => !finished).length,
        body: () => body(h, queries, entries, coordinator, model, sources),
      }
    : undefined
}
