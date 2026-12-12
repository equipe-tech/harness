import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Record, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { archiveRecovery, pickedThread, recoveredArchive } from './app-thread-navigation.ts'
import {
  archiveNoticeDuration,
  changedArchive,
  startedArchiveChange,
  UnarchiveThread,
} from './workspace/components/ThreadArchive.ts'
import type { ArchiveChange } from './workspace/components/ThreadArchive.ts'
import { isArchived } from './workspace/thread-summary.ts'

const listedThread = (workspace: WorkspaceResult, id: string) =>
  AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)
    : undefined

const pendingTarget = (workspace: WorkspaceResult, id: string, target: ArchiveChange['target']) => {
  if (target === null || !AsyncResult.isSuccess(workspace)) {
    return target
  }

  const thread = listedThread(workspace, id)

  return thread === undefined || isArchived(thread) === (target === 'Archived') ? null : target
}

const settledArchives = (
  { model, queries }: Parameters<typeof requestedUnarchive>[0],
  id: ThreadId,
  result: Pick<ArchiveChange, 'worktree'> | Pick<ArchiveChange, 'error'>,
) => {
  const change = model.archives[id]
  const expected = 'error' in result ? change?.previousTarget : change?.target

  return changedArchive(model.archives, id, {
    sending: false,
    previousTarget: null,
    target: pendingTarget(queries.workspace, id, expected ?? null),
    ...result,
  })
}

const requestedUnarchive = AppDef.update('RequestedUnarchive', ($, { id }) => {
  const archives = startedArchiveChange($.model.archives, id, 'Active')

  if (archives === undefined) {
    return $.evolve({ threadOptions: false, threadMenu: null })
  }

  return $.evolve({
    threadOptions: false,
    threadMenu: null,
    archives,
    archiveRecovery: archiveRecovery($, id, 'InPlace'),
    archiveNotice: (notice) => (notice?.id === id ? null : notice),
  }).run(
    UnarchiveThread.make({ id }).pipe(
      Command.match({
        onSuccess: () => AppMessage.UnarchivedThread({ id }),
        onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
      }),
    ),
  )
})

const archivedThread = AppDef.update('ArchivedThread', ($, { id, worktree, sequence }) => {
  const { archiveRecovery: recovery, lastArchiveSuccess } = $.model
  const thread = listedThread($.queries.workspace, id)
  const archives = settledArchives($, id, { worktree })
  const archived = archives[id]?.target === 'Archived' || thread?.archivedAt !== undefined

  return $.evolve({
    archives,
    archiveRecovery: recovery?.id === id ? null : recovery,
    lastArchiveSuccess: Math.max(sequence, lastArchiveSuccess),
    archiveNotice: (notice) =>
      sequence > lastArchiveSuccess && archived
        ? {
            id,
            title: thread?.title ?? 'this thread',
            reopens: recovery?.id === id && recovery.advanced,
            sequence,
          }
        : notice,
  })
})

const requestedArchiveUndo = AppDef.update('RequestedArchiveUndo', ($) => {
  const notice = $.model.archiveNotice

  if (notice === null) {
    return $.model
  }

  const { id } = notice

  return $.combine(
    ($) => requestedUnarchive($, AppMessage.RequestedUnarchive({ id })),
    ($) => (notice.reopens ? pickedThread($, AppMessage.PickedThread({ id })) : $.model),
  )
})

const archiveNoticeSubscription = ({ archiveNotice }: AppModel) =>
  archiveNotice !== null &&
  Subscription.make(
    `archive-notice-${archiveNotice.sequence}`,
    Stream.fromEffect(
      Effect.as(
        Effect.sleep(archiveNoticeDuration),
        AppMessage.ElapsedArchiveNotice({ sequence: archiveNotice.sequence }),
      ),
    ),
  )

const reflected = (workspace: WorkspaceResult) => (change: ArchiveChange, id: string) => {
  const target = change.previousTarget ?? change.target

  return target !== null && pendingTarget(workspace, id, target) === null
}

export const archiveSubscriptions = (model: AppModel, workspace: WorkspaceResult) => [
  archiveNoticeSubscription(model),
  Record.some(model.archives, reflected(workspace)) &&
    Subscription.make('reflected-archives', Stream.make(AppMessage.ReflectedArchives())),
]

export const threadArchiveUpdates = {
  ArchivedThread: archivedThread,
  RequestedUnarchive: requestedUnarchive,
  UnarchivedThread: AppDef.update('UnarchivedThread', ($, { id }) =>
    $.evolve({
      archives: settledArchives($, id, { worktree: null }),
      archiveRecovery: (current) => (current?.id === id ? null : current),
    }),
  ),
  ReflectedArchives: AppDef.update('ReflectedArchives', ($) => {
    const confirmed = reflected($.queries.workspace)

    return $.evolve({
      archives: (archives) =>
        Record.map(archives, (change, id) => {
          if (!confirmed(change, id)) {
            return change
          }

          return change.previousTarget === null
            ? { ...change, target: null }
            : { ...change, previousTarget: null }
        }),
    })
  }),
  FailedArchiveChange: AppDef.update('FailedArchiveChange', ($, { id, reason }) =>
    $.combine(recoveredArchive, ($) =>
      $.evolve({ archives: settledArchives($, id, { error: reason }) }),
    ),
  ),
  RequestedArchiveUndo: requestedArchiveUndo,
  ElapsedArchiveNotice: AppDef.update('ElapsedArchiveNotice', ($, { sequence }) =>
    $.evolve({ archiveNotice: (notice) => (notice?.sequence === sequence ? null : notice) }),
  ),
}
