import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { listedThread, shownThread, threadArgs } from './app-queries.ts'
import type { ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { archiveAdvance } from './app-thread-navigation.ts'
import { GetProviderUsage } from './queries/GetProviderUsage.ts'
import { RecentThreads } from './queries/GetRecentThread.ts'
import { GetThread } from './queries/GetThread.ts'
import { isArchived } from './workspace/thread-summary.ts'

const retain = (id: ThreadId, destination: 'retain' | 'prepare') =>
  Stream.tap<AsyncResult.AsyncResult<ThreadDetail, unknown>, void, never, RecentThreads>(
    (result) =>
      AsyncResult.isSuccess(result) && result.value.id === id
        ? RecentThreads.use((recent) => recent[destination](result.value))
        : Effect.void,
  )

const keepThread = (id: ThreadId, generation: number) =>
  Subscription.make('recent-thread', [id, generation], () =>
    GetThread.changes(threadArgs(id, generation)).pipe(
      retain(id, 'retain'),
      Stream.filter(AsyncResult.isSuccess),
      Stream.map(({ value }) => value.meters?.quota?.observedAt),
      Stream.changes,
      Stream.drop(1),
      Stream.tap(() => GetProviderUsage.invalidate()),
      Stream.drain,
    ),
  )

const prefetch = (id: ThreadId, generation: number) =>
  Subscription.make('intended-thread', [id, generation], () =>
    Stream.unwrap(
      Effect.as(Effect.sleep('120 millis'), GetThread.changes(threadArgs(id, generation))),
    ).pipe(retain(id, 'prepare'), Stream.interruptWhen(Effect.sleep('15 seconds')), Stream.drain),
  )

const expirePrevious = (id: ThreadId | null) =>
  id !== null &&
  Subscription.make('expire-previous', id, () =>
    Stream.fromEffect(
      Effect.as(Effect.sleep('15 seconds'), AppMessage.ExpiredPreviousThread({ id })),
    ),
  )

const archiveIntent = (model: AppModel, thread: ThreadDetail) => {
  const trigger = model.drafts[thread.id]?.trigger

  return (
    model.threadOptions ||
    model.threadMenu?.id === thread.id ||
    model.hoveredThread === thread.id ||
    (trigger?._tag === 'Open' && trigger.character === '/' && trigger.query.startsWith('a'))
  )
}

const listedCoordinator = (workspace: Workspace, id: ThreadId | null): id is ThreadId =>
  id !== null && workspace.threads.some((row) => row.id === id && row.coordinator === undefined)

type Queries = { readonly workspace: WorkspaceResult; readonly thread: ThreadResult }

const intendedThread = (model: AppModel, queries: Queries, initial: ThreadId | null) => {
  const { thread } = queries

  if (!AsyncResult.isSuccess(thread) || !archiveIntent(model, thread.value)) {
    return model.hoveredThread
  }

  const summary = listedThread(queries.workspace, thread.value.id) ?? thread.value

  return !isArchived(summary, model.archives[summary.id]) && thread.value.runId === undefined
    ? (archiveAdvance(queries, model, initial, thread.value.id)?.next ?? null)
    : null
}

export const threadPrefetch = (model: AppModel, queries: Queries, initial: ThreadId | null) => {
  const { workspace } = queries

  if (!AsyncResult.isSuccess(workspace) || workspace.value.preview) {
    return []
  }

  const current = shownThread(queries.thread)
  const previous = model.previousThread

  const intent =
    model.settings === null && !workspace.value.reconnecting
      ? intendedThread(model, queries, initial)
      : null

  const watched = workspace.value.reconnecting ? [current] : [current, previous]
  const recent = new Set(watched.filter((id) => listedCoordinator(workspace.value, id)))

  return [
    ...Array.from(recent, (id) => keepThread(id, model.threadGeneration)),
    expirePrevious(previous),
    listedCoordinator(workspace.value, intent) &&
      !recent.has(intent) &&
      prefetch(intent, model.threadGeneration),
  ]
}
