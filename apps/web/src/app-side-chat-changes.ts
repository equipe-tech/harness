import type { ThreadId } from '@harness/contracts/ids'
import type { SideChatChange } from '@harness/contracts/side-chat'
import { Record } from 'effect'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { besideCaptain, sideParent, sideRunOpen } from './app-chat-thread.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { changedDraft, savedDraftUpdates } from './app-saved-drafts.ts'
import { AppMessage } from './app-state.ts'
import { deletionStarted } from './app-thread-delivery.ts'
import { pickedThread } from './app-thread-navigation.ts'
import {
  answeredPrompt,
  sentPrompt,
  shownPrompt,
  shownSidePrompt,
  withoutPrompt,
} from './workspace/deletion-prompts.ts'
import { RemoveSideChat, UpdateSideChat } from './workspace/side-chat-commands.ts'
import { SideChatsTab, waitsForRun } from './workspace/side-chats.ts'
import { discardableSide, editableSide, unsentSide } from './workspace/side-start.ts'
import type { SideStart } from './workspace/side-start.ts'
import { startedThreadChange } from './workspace/thread-changes.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'
import {
  focusedSideChat,
  leftSideChat,
  parentOwned,
  returnedSideChat,
  shownSideChat,
} from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

const focusTab = () => HtmlCommand.focus(SideChatsTab, () => Component.noop)

const editedSide = ($: AppUpdate, id: ThreadId, edit: (side: SideStart) => SideStart) =>
  $.combine(
    ($) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => ({ ...draft, side: draft.side && edit(draft.side) })),
      }),
    changedDraft($.model, id),
  )

const sentChange = ($: AppUpdate, id: ThreadId, change: SideChatChange) =>
  $.evolve({
    sideChats: (state) => ({
      ...state,
      changes: { ...state.changes, [id]: { change, error: null } },
      promoted:
        change._tag === 'OpenAsThread'
          ? { id, navigation: $.model.manualNavigation }
          : state.promoted,
    }),
  }).run(
    UpdateSideChat.make({ id, change }).pipe(
      Command.match({
        onSuccess: () => AppMessage.SettledSideChange({ id, error: null }),
        onFailure: ({ reason }) => AppMessage.SettledSideChange({ id, error: reason }),
      }),
    ),
  )

const refusedChange = ($: AppUpdate, id: ThreadId, change: SideChatChange) =>
  $.evolve({
    sideChats: (state) => ({
      ...state,
      changes: { ...state.changes, [id]: { change, error: 'OpenRun' } },
    }),
  })

const allowsEdits = (change: SideChatChange) =>
  change._tag === 'SetAccess' && change.access === 'Edits'

const captainRefuses = ($: AppUpdate, id: ThreadId, change: SideChatChange) =>
  allowsEdits(change) && besideCaptain($.queries, sideParent($, id))

const unsentChange = ($: AppUpdate, id: ThreadId, change: SideChatChange) =>
  change._tag === 'SetAccess' && editableSide($.model.drafts[id] ?? blankDraft)
    ? editedSide($, id, (side) => ({ ...side, access: change.access }))
    : $.model

const requestedChange = AppDef.update('RequestedSideChange', ($, { id, change }) => {
  const current = $.model.sideChats.changes[id]

  if (captainRefuses($, id, change)) {
    return $.model
  }

  if (unsentSide($.model.drafts[id]?.side ?? null)) {
    return unsentChange($, id, change)
  }

  if (current?.error === null || connectedWorkspace($.queries.workspace) === undefined) {
    return $.model
  }

  return waitsForRun(change) && sideRunOpen($, id)
    ? refusedChange($, id, change)
    : sentChange($, id, change)
})

const settledChange = AppDef.update('SettledSideChange', ($, { id, error }) => {
  const current = $.model.sideChats.changes[id]

  if (current === undefined) {
    return $.model
  }

  const finished = error === null && current.change._tag === 'Finish'
  const focused = finished && focusedSideChat($.model.workerPanel)?.id === id

  return $.evolve({
    workerPanel: (panel) => (finished ? leftSideChat(panel, id) : panel),
    sideChats: (state) => ({
      ...state,
      changes:
        error === null
          ? Record.remove(state.changes, id)
          : { ...state.changes, [id]: { ...current, error } },
      promoted: error !== null && state.promoted?.id === id ? null : state.promoted,
    }),
  }).run(...(focused ? [focusTab()] : []))
})

const listedPromoted = AppDef.update('ListedPromotedThread', ($, { id }) => {
  const { promoted } = $.model.sideChats

  if (promoted?.id !== id) {
    return $.model
  }

  return $.combine(
    ($) =>
      $.evolve({
        sideChats: (state) => ({ ...state, promoted: null }),
        workerPanel: (panel) => leftSideChat(panel, id),
      }),
    ($) =>
      promoted.navigation === $.model.manualNavigation
        ? pickedThread($, AppMessage.PickedThread({ id }))
        : $.model,
  )
})

const leftChat = ($: AppUpdate, id: ThreadId) => {
  const focused = shownSideChat($.model.workerPanel)?.id === id

  return $.evolve({ workerPanel: (panel) => leftSideChat(panel, id) }).run(
    ...(focused ? [focusTab()] : []),
  )
}

const forgotten = ($: AppUpdate, id: ThreadId) =>
  $.combine(
    ($) => leftChat($, id),
    ($) =>
      $.evolve({
        deletions: (prompts) => withoutPrompt(prompts, id),
        sideChats: (state) => ({ ...state, changes: Record.remove(state.changes, id) }),
      }),
    ($) =>
      savedDraftUpdates.DeletedThread(
        $,
        AppMessage.DeletedThread({ id, worktree: { _tag: 'None' } }),
      ),
  )

const confirmedDeletion = AppDef.update('ConfirmedSideDeletion', ($) => {
  const prompt = shownSidePrompt($.model.deletions)

  if (prompt === null) {
    return $.model
  }

  const { id } = prompt

  return $.combine(
    ($) => leftChat($, id),
    ($) =>
      $.evolve({
        ...startedThreadChange($.model, id, { _tag: 'Delete' }),
        deletions: (prompts) => sentPrompt(prompts, id),
      }).run(
        RemoveSideChat.make({ id }).pipe(
          Command.match({
            onSuccess: () => AppMessage.SettledSideDeletion({ id, error: null }),
            onFailure: ({ reason }) => AppMessage.SettledSideDeletion({ id, error: reason }),
          }),
        ),
      ),
  )
})

const returnedChat = ($: AppUpdate, id: ThreadId) => {
  const parent = sideParent($, id)

  return parent !== undefined &&
    selectedId($.queries.workspace, $.model, $.props.selected) === parent
    ? $.evolve({ workerPanel: (panel) => returnedSideChat(panel, { id, parent }) })
    : $.model
}

const settledDeletion = AppDef.update('SettledSideDeletion', ($, { id, error }) =>
  error === null
    ? forgotten($, id)
    : $.combine(
        ($) =>
          $.evolve({
            threadChanges: (changes) =>
              changes.filter((change) => change.id !== id || change.edit._tag !== 'Delete'),
            deletions: (prompts) =>
              answeredPrompt(prompts, { _tag: 'SideChat', id, sending: false, error }),
          }),
        ($) => returnedChat($, id),
      ),
)

export const sideChatChangeUpdates = {
  PickedSideSettings: AppDef.update('PickedSideSettings', ($, { id, settings }) =>
    editableSide($.model.drafts[id] ?? blankDraft)
      ? editedSide($, id, ({ parent, access, project, projectName }) => ({
          parent,
          access,
          project,
          projectName,
          ...settings,
        }))
      : $.model,
  ),
  RequestedSideChange: requestedChange,
  SettledSideChange: settledChange,
  ListedPromotedThread: listedPromoted,
  RequestedSideDeletion: AppDef.update('RequestedSideDeletion', ($, { id }) =>
    shownPrompt($.model.deletions) !== null || deletionStarted($.model, id)
      ? $.model
      : $.evolve({
          deletions: (prompts) => [
            ...prompts,
            { _tag: 'SideChat', id, sending: false, error: null },
          ],
        }),
  ),
  ClosedSideDeletion: AppDef.update('ClosedSideDeletion', ($) => {
    const prompt = shownSidePrompt($.model.deletions)

    return prompt === null
      ? $.model
      : $.evolve({ deletions: (prompts) => withoutPrompt(prompts, prompt.id) })
  }),
  ConfirmedSideDeletion: confirmedDeletion,
  SettledSideDeletion: settledDeletion,
  DiscardedSideChat: AppDef.update('DiscardedSideChat', ($, { id }) =>
    discardableSide($.model.drafts[id] ?? blankDraft) ? forgotten($, id) : $.model,
  ),
  LostSideChat: AppDef.update('LostSideChat', ($, { id }) =>
    focusedSideChat($.model.workerPanel)?.id === id
      ? $.evolve({ workerPanel: parentOwned }).run(focusTab())
      : $.model,
  ),
  MissedSideChat: AppDef.update('MissedSideChat', ($, { id }) =>
    editedSide($, id, (side) => ({ ...side, gone: true })),
  ),
}
