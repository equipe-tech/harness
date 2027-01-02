import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Record, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { listedThread, startingThread } from './app-queries.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { requestedRestorePrompt } from './app-team-prompt.ts'
import {
  archiveRecovery,
  pickedThread,
  recoveredArchive,
  settledAdvance,
} from './app-thread-navigation.ts'
import {
  archiveNoticeDuration,
  changedArchive,
  startedArchiveChange,
  UnarchiveThread,
  withoutNoticed,
} from './workspace/components/ThreadArchive.ts'
import type { ArchiveChange } from './workspace/components/ThreadArchive.ts'
import { isArchived } from './workspace/thread-summary.ts'

const pendingTarget = (
  workspace: WorkspaceResult,
  id: string,
  target: ArchiveChange['target'],
  revision: ArchiveChange['revision'],
) => {
  if (target === null || !AsyncResult.isSuccess(workspace)) {
    return target
  }

  if (revision !== null) {
    return (workspace.value.archiveRevision ?? 0) >= revision ? null : target
  }

  const thread = listedThread(workspace, id)

  return thread === undefined || isArchived(thread) === (target === 'Archived') ? null : target
}

const settledArchives = (
  { model, queries }: Parameters<typeof requestedUnarchive>[0],
  id: ThreadId,
  result: Pick<ArchiveChange, 'worktree' | 'revision'> | Pick<ArchiveChange, 'error'>,
) => {
  const change = model.archives[id]
  const expected = 'error' in result ? change?.previousTarget : change?.target
  const revision = 'error' in result ? (change?.revision ?? null) : result.revision

  return changedArchive(model.archives, id, {
    sending: false,
    previousTarget: null,
    target: pendingTarget(queries.workspace, id, expected ?? null, revision),
    ...result,
  })
}

export const archiveUndoTarget = (
  workspace: WorkspaceResult,
  archives: AppModel['archives'],
  id: ThreadId,
) => {
  const change = archives[id]

  if (change?.sending) {
    return false
  }

  const target = pendingTarget(workspace, id, change?.target ?? null, change?.revision ?? null)

  return target === null
    ? listedThread(workspace, id)?.archivedAt !== undefined
    : target === 'Archived'
}

const requestedUnarchive = AppDef.update('RequestedUnarchive', ($, { id }) => {
  const archives = startedArchiveChange($.model.archives, id, 'Active')

  if (startingThread($.queries, id) || archives === undefined) {
    return $.evolve({ threadOptions: false, threadMenu: null })
  }

  const prompt = requestedRestorePrompt($, id, false)

  if (prompt) {
    return prompt
  }

  return $.evolve({
    threadOptions: false,
    threadMenu: null,
    archives,
    archiveRecovery: archiveRecovery($, id, 'InPlace'),
    archiveNotice: (notice) => withoutNoticed(notice, id),
  }).run(
    UnarchiveThread.make({ id }).pipe(
      Command.match({
        onSuccess: (revision) => AppMessage.UnarchivedThread({ id, revision }),
        onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
      }),
    ),
  )
})

const archivedThread = AppDef.update(
  'ArchivedThread',
  ($, { id, worktree, revision, sequence, advance }) => {
    const { manualNavigation, lastArchiveSuccess } = $.model
    const thread = listedThread($.queries.workspace, id)
    const archives = settledArchives($, id, { worktree, revision })
    const archived = archiveUndoTarget($.queries.workspace, archives, id)

    return $.combine(settledAdvance, ($) =>
      $.evolve({
        archives,
        lastArchiveSuccess: Math.max(sequence, lastArchiveSuccess),
        archiveNotice: (notice) =>
          sequence > lastArchiveSuccess && archived
            ? {
                threads: [{ id, title: thread?.title ?? 'this thread' }],
                reopens: advance?.navigation === manualNavigation ? id : null,
                sequence,
              }
            : notice,
      }),
    )
  },
)

const requestedArchiveUndo = AppDef.update('RequestedArchiveUndo', ($) => {
  const notice = $.model.archiveNotice

  if (notice === null) {
    return $.model
  }

  const { reopens, threads } = notice

  const eligible = threads.filter(({ id }) =>
    archiveUndoTarget($.queries.workspace, $.model.archives, id),
  )

  return $.combine(
    ...eligible.toReversed().map(
      ({ id }) =>
        ($: Parameters<typeof requestedUnarchive>[0]) =>
          requestedUnarchive($, AppMessage.RequestedUnarchive({ id })),
    ),
    ($) =>
      reopens !== null && eligible.some(({ id }) => id === reopens)
        ? pickedThread($, AppMessage.PickedThread({ id: reopens }))
        : $.model,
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
  if (
    change.sending &&
    AsyncResult.isSuccess(workspace) &&
    workspace.value.archiveRevision !== undefined
  ) {
    return false
  }

  const target = change.previousTarget ?? change.target

  return target !== null && pendingTarget(workspace, id, target, change.revision) === null
}

const reopened = ({ archives, archiveNotice }: AppModel, workspace: WorkspaceResult) => {
  if (archiveNotice === null || !AsyncResult.isSuccess(workspace)) {
    return false
  }

  return archiveNotice.threads.every(({ id }) => {
    const change = archives[id]

    return (
      change !== undefined &&
      !change.sending &&
      pendingTarget(workspace, id, change.target, change.revision) === null &&
      listedThread(workspace, id)?.archivedAt === undefined
    )
  })
}

export const archiveSubscriptions = (model: AppModel, workspace: WorkspaceResult) => [
  archiveNoticeSubscription(model),
  (Record.some(model.archives, reflected(workspace)) || reopened(model, workspace)) &&
    Subscription.make('reflected-archives', Stream.make(AppMessage.ReflectedArchives())),
]

export const threadArchiveUpdates = {
  ArchivedThread: archivedThread,
  RequestedUnarchive: requestedUnarchive,
  UnarchivedThread: AppDef.update('UnarchivedThread', ($, { id, revision }) =>
    $.evolve({
      archives: settledArchives($, id, { worktree: null, revision }),
      archiveRecovery: (current) => (current?.id === id ? null : current),
    }),
  ),
  ReflectedArchives: AppDef.update('ReflectedArchives', ($) => {
    const confirmed = reflected($.queries.workspace)

    return $.evolve({
      archiveNotice: reopened($.model, $.queries.workspace) ? null : $.model.archiveNotice,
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
    $.combine(
      recoveredArchive,
      ($) => $.evolve({ archives: settledArchives($, id, { error: reason }) }),
      ($) => (reason === 'InvalidSettings' && requestedRestorePrompt($, id, true)) || $.model,
    ),
  ),
  RequestedArchiveUndo: requestedArchiveUndo,
  ElapsedArchiveNotice: AppDef.update('ElapsedArchiveNotice', ($, { sequence }) =>
    $.evolve({ archiveNotice: (notice) => (notice?.sequence === sequence ? null : notice) }),
  ),
}
