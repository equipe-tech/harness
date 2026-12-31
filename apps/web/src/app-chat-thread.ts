import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import { listedThread } from './app-queries.ts'
import type { AppScope, ThreadResult } from './app-sheet.ts'
import { hasCaptainRole } from './workspace/project-captain.ts'
import { pendingSideChat } from './workspace/side-start.ts'
import type { SideStart } from './workspace/side-start.ts'
import { isSideChat, keepsRunOpen } from './workspace/thread-summary.ts'
import { shownSideChat } from './workspace/worker-panel.ts'

type ChatScope = Pick<AppScope, 'model' | 'queries'>

export const sideParent = ({ model, queries: { workspace } }: ChatScope, id: ThreadId) => {
  const row = listedThread(workspace, id)

  if (row === undefined) {
    return model.drafts[id]?.side?.parent
  }

  return isSideChat(row) ? row.coordinator : undefined
}

export const besideCaptain = (
  { workspace, thread }: Pick<ChatScope['queries'], 'workspace' | 'thread'>,
  parent: ThreadId | undefined,
) =>
  hasCaptainRole(listedThread(workspace, parent ?? null)) ||
  (AsyncResult.isSuccess(thread) && thread.value.id === parent && hasCaptainRole(thread.value))

export const sideRunOpen = (scope: ChatScope, id: ThreadId) => {
  const row = listedThread(scope.queries.workspace, id)
  const thread = chatThread(scope, id)

  return (
    (row !== undefined && keepsRunOpen(row)) ||
    (AsyncResult.isSuccess(thread) && thread.value.id === id && thread.value.runId !== undefined)
  )
}

const replacesPending = (shown: ThreadResult, id: ThreadId, { started }: SideStart) =>
  AsyncResult.isSuccess(shown)
    ? shown.value.id === id
    : started === true && AsyncResult.isFailure(shown)

export const chatThread = (
  { model, queries: { thread, sideChat } }: ChatScope,
  id: ThreadId,
): ThreadResult => {
  const shown = shownSideChat(model.workerPanel)?.id === id ? sideChat : undefined
  const side = model.drafts[id]?.side

  if (!side) {
    return shown ?? thread
  }

  return shown !== undefined && replacesPending(shown, id, side)
    ? shown
    : AsyncResult.success(pendingSideChat(id, side))
}
