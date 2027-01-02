import { ThreadId } from '@harness/contracts/ids'
import { ForkedResponse } from '@harness/contracts/thread-fork'
import { Effect, Record, Schema, Stream } from 'effect'
import { Command, Component, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { listedThread } from './app-queries.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import {
  BeginFork,
  forkPending,
  forkTitle,
  hostsForks,
  retriesFork,
} from './workspace/thread-forks.ts'
import type { ThreadFork } from './workspace/thread-forks.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

const NameFork = Command.make(
  'workspace/NameFork',
  { args: { thread: ThreadId, response: Schema.optionalKey(ForkedResponse) } },
  (request) =>
    Effect.sync(() => AppMessage.NamedFork({ ...request, id: ThreadId.make(crypto.randomUUID()) })),
)

const began = (thread: ThreadId, { id, title, response }: ThreadFork) =>
  BeginFork.make({ id, thread, title, ...(response && { response }) }).pipe(
    Command.match({
      onSuccess: () => Component.noop,
      onFailure: ({ reason }) => AppMessage.FailedFork({ thread, id, reason }),
    }),
  )

const forkableThread = (
  { model, queries }: Pick<AppScope, 'model' | 'queries'>,
  thread: ThreadId,
) => {
  const row = connectedWorkspace(queries.workspace) && listedThread(queries.workspace, thread)

  return row && hostsForks(row, model.archives[thread]) && !forkPending(model.forks[thread])
    ? row
    : undefined
}

export const requestedFork = AppDef.update('RequestedFork', ($, request) => {
  const { thread, response } = request

  if (forkableThread($, thread) === undefined) {
    return $.model
  }

  const fork = $.model.forks[thread]

  if (fork === undefined || !retriesFork(fork, response)) {
    return $.run(NameFork.make({ thread, ...(response && { response }) }))
  }

  const retried = { ...fork, navigation: $.model.manualNavigation, error: null }

  return $.evolve({ forks: (forks) => ({ ...forks, [thread]: retried }) }).run(
    began(thread, retried),
  )
})

const withoutFork = (forks: AppModel['forks'], thread: ThreadId) => Record.remove(forks, thread)

export const threadForkUpdates = {
  RequestedFork: requestedFork,
  NamedFork: AppDef.update('NamedFork', ($, { thread, id, response }) => {
    const row = forkableThread($, thread)

    if (row === undefined) {
      return $.model
    }

    const fork: ThreadFork = {
      id,
      title: forkTitle(row.title),
      ...(response && { response }),
      navigation: $.model.manualNavigation,
      error: null,
    }

    return $.evolve({ forks: (forks) => ({ ...forks, [thread]: fork }) }).run(began(thread, fork))
  }),
  FailedFork: AppDef.update('FailedFork', ($, { thread, id, reason }) => {
    const fork = $.model.forks[thread]

    return fork?.id === id
      ? $.evolve({ forks: (forks) => ({ ...forks, [thread]: { ...fork, error: reason } }) })
      : $.model
  }),
  ListedFork: AppDef.update('ListedFork', ($, { thread, id }) => {
    const fork = $.model.forks[thread]

    if (fork?.id !== id) {
      return $.model
    }

    return $.combine(
      ($) => $.evolve({ forks: (forks) => withoutFork(forks, thread) }),
      ($) =>
        fork.navigation === $.model.manualNavigation
          ? pickedThread($, AppMessage.PickedThread({ id }))
          : $.model,
    )
  }),
}

export const threadForkSubscriptions = ({ model, queries: { workspace } }: AppScope) =>
  Object.entries(model.forks).map(
    ([thread, { id }]) =>
      listedThread(workspace, id) !== undefined &&
      Subscription.make(
        `listed-fork-${id}`,
        Stream.make(AppMessage.ListedFork({ thread: ThreadId.make(thread), id })),
      ),
  )
