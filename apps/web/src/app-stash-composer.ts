import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { chatThread } from './app-chat-thread.ts'
import { namedSources } from './app-commands.ts'
import { activeComposer } from './app-composer.ts'
import type { AppUpdate } from './app-definition.ts'
import { focusedChat, openLayers } from './app-escape.ts'
import { listedThread, selectedId } from './app-queries.ts'
import { composerThread, isComposing } from './app-sheet.ts'
import type { AppScope } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { checkoutDefaults } from './settings/preferences.ts'
import { coversThread } from './workspace/inbox.ts'
import { groupDraftKey, startedDraft } from './workspace/new-chat-draft.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'
import { chatStashOwner, StashOwner } from './workspace/stash-panel.ts'
import type { ChatOwner } from './workspace/stash-panel.ts'
import type { StashPlace } from './workspace/stashed-draft.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isSideChat } from './workspace/thread-summary.ts'
import { composerOwner, coversCoordinator } from './workspace/worker-panel.ts'

type StashComposer = {
  readonly draft: ThreadDraft | (NewChatDraft & { readonly outbox?: null })
  readonly sending: boolean
  readonly place: StashPlace
  readonly workers: ReadonlyArray<ThreadId>
}

const composesChat = ({ model, props, queries: { workspace } }: AppScope) =>
  isComposing(workspace, model.composing, selectedId(workspace, model, props.selected) ?? null)

const takesShortcut = ({ workerPanel, overlaidPanel }: AppModel, thread: ThreadDetail) =>
  isSideChat(thread) || !coversCoordinator(workerPanel, overlaidPanel)

export const shortcutStashOwner = (scope: AppScope) => {
  const { model } = scope
  const { state, thread } = focusedChat(scope)

  if (coversThread(model) || openLayers(state).includes(true)) {
    return undefined
  }

  if (composesChat(scope)) {
    return chatStashOwner(model)
  }

  return thread && composerOwner(model.workerPanel) !== 'Room' && takesShortcut(model, thread)
    ? StashOwner.Thread({ id: thread.id })
    : undefined
}

export const chatDraftOf = (
  { chatProject, newChatDraft, groupDrafts }: AppModel,
  { project, group }: ChatOwner,
) => {
  if (project !== null && group !== null) {
    return groupDrafts[groupDraftKey(project, group)]?.draft ?? null
  }

  return chatProject === null || chatProject === newChatDraft?.project ? newChatDraft : null
}

export const startedChatDraft = (
  { model, props, queries: { workspace } }: AppScope,
  owner: ChatOwner,
): NewChatDraft => {
  const { project, group } = owner

  const listed = listedThread(workspace, selectedId(workspace, model, props.selected) ?? null)

  return (
    chatDraftOf(model, owner) ?? {
      ...startedDraft(checkoutDefaults(model.preferences)),
      project: project ?? model.chatProject ?? listed?.project ?? null,
      ...(group !== null && { group }),
    }
  )
}

const threadComposer = ($: AppUpdate, id: ThreadId): StashComposer | undefined => {
  const { model, queries } = $
  const state = { ...model, selected: id, composing: false }
  const thread = composerThread(queries.workspace, chatThread($, id), state)

  if (thread === undefined || !activeComposer($, id)) {
    return undefined
  }

  const draft = model.drafts[id] ?? blankDraft

  return {
    draft,
    sending: draft.sending,
    place: { project: thread.project, thread: id },
    workers: namedSources(queries.workspace, thread, model).workers.map((worker) => worker.id),
  }
}

const chatComposer = (scope: AppScope, owner: ChatOwner): StashComposer | undefined => {
  const { model } = scope
  const current = chatStashOwner(model)

  if (!composesChat(scope) || current.group !== owner.group || current.project !== owner.project) {
    return undefined
  }

  const draft = startedChatDraft(scope, owner)

  return {
    draft,
    sending: model.creating !== null,
    place: { project: draft.project, thread: null },
    workers: [],
  }
}

export const stashComposer = ($: AppUpdate, owner: StashOwner) =>
  StashOwner.match(owner, {
    Thread: ({ id }) => threadComposer($, id),
    Chat: (chat) => chatComposer($, chat),
  })

export const listedThreads = ({ queries: { workspace } }: Pick<AppScope, 'queries'>) =>
  AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
