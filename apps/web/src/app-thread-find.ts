import type { ThreadId } from '@harness/contracts/ids'
import { Stream } from 'effect'
import { Subscription } from 'effect/ui'

import { chatThread } from './app-chat-thread.ts'
import type { AppUpdate } from './app-definition.ts'
import { openThread } from './app-sheet.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { shownThreadId } from './app-thread-navigation.ts'
import { coversThread } from './workspace/inbox.ts'
import { coversCoordinator, focusedSideChat, shownSideChat } from './workspace/worker-panel.ts'

const findTarget = ({ model, props, queries }: AppScope) => {
  if (coversThread(model)) {
    return undefined
  }

  const covered = coversCoordinator(model.workerPanel, model.overlaidPanel)
  const side = covered ? shownSideChat(model.workerPanel) : focusedSideChat(model.workerPanel)
  const main = covered ? null : shownThreadId(queries.workspace, model, props.selected)
  const id = side?.id ?? main

  if (id === null) {
    return undefined
  }

  const thread = openThread(chatThread({ model, queries }, id), id)

  return thread === undefined || thread.starting ? undefined : id
}

export const requestedFind = (scope: AppScope) => {
  const thread = findTarget(scope)

  return thread && AppMessage.RequestedThreadFind({ thread })
}

export const findShortcut = (scope: AppScope) => {
  const message = requestedFind(scope)

  return message ? [{ key: 'f', mod: true, shift: false, whileTyping: true, message }] : []
}

export const staleFind = ({ model, props, queries }: AppScope) => {
  const { find, workerPanel } = model

  return (
    find !== null &&
    find.thread !== shownThreadId(queries.workspace, model, props.selected) &&
    find.thread !== shownSideChat(workerPanel)?.id &&
    Subscription.make(`stale-find-${find.thread}`, Stream.make(AppMessage.ClosedThreadFind()))
  )
}

export const threadFindUpdates = {
  RequestedThreadFind: ($: AppUpdate, { thread }: { readonly thread: ThreadId }) =>
    $.evolve({
      find: (find) =>
        find?.thread === thread
          ? { ...find, request: find.request + 1 }
          : { thread, request: 0, searching: false },
    }),
  ChangedThreadFind: ($: AppUpdate, { searching }: { readonly searching: boolean }) =>
    $.evolve({ find: (find) => find && { ...find, searching } }),
  ClosedThreadFind: ($: AppUpdate) => $.evolve({ find: null }),
}
