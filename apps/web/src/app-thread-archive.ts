import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { startedChat } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread, showsThread } from './app-thread-navigation.ts'
import {
  archiveNoticeDuration,
  changedArchive,
  UnarchiveThread,
} from './workspace/components/ThreadArchive.ts'
import type { ArchiveAdvance } from './workspace/components/ThreadArchive.ts'
import { isArchived } from './workspace/thread-summary.ts'

type Update = Parameters<typeof requestedUnarchive>[0]

type WorkspaceResult = AsyncResult.AsyncResult<Workspace, WorkspaceError>

const listedThread = (workspace: WorkspaceResult, id: ThreadId | null) =>
  AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)
    : undefined

const advanced = ($: Update, { project, next }: ArchiveAdvance) => {
  const thread = listedThread($.queries.workspace, next)

  return thread !== undefined && !isArchived(thread)
    ? pickedThread($, AppMessage.PickedThread({ id: thread.id }))
    : startedChat($, AppMessage.StartedChat({ project }))
}

const requestedUnarchive = AppDef.update('RequestedUnarchive', ($, { id }) =>
  $.model.archives[id]?.sending === true
    ? $.evolve({ threadOptions: false, threadMenu: null })
    : $.evolve({
        threadOptions: false,
        threadMenu: null,
        archives: (archives) => changedArchive(archives, id, { sending: true, error: null }),
        archiveNotice: (notice) => (notice?.id === id ? null : notice),
      }).run(
        UnarchiveThread.make({ id }).pipe(
          Command.match({
            onSuccess: () => AppMessage.UnarchivedThread({ id }),
            onFailure: ({ reason }) => AppMessage.FailedArchiveChange({ id, reason }),
          }),
        ),
      ),
)

const archivedThread = AppDef.update('ArchivedThread', ($, { id, worktree }) => {
  const plan = $.model.archiveAdvance?.id === id ? $.model.archiveAdvance : null
  const advances = plan !== null && showsThread($.queries.workspace, $.model, $.props.selected, id)

  return $.combine(
    ($) =>
      $.evolve({
        archives: (archives) => changedArchive(archives, id, { sending: false, worktree }),
        archiveAdvance: (current) => (current?.id === id ? null : current),
        archiveNotice: (notice) => ({
          id,
          title: listedThread($.queries.workspace, id)?.title ?? 'this thread',
          reopens: advances,
          sequence: (notice?.sequence ?? 0) + 1,
        }),
      }),
    ($) => (plan !== null && advances ? advanced($, plan) : $.model),
  )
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

export const archiveNoticeSubscription = ({ archiveNotice }: AppModel) =>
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

export const threadArchiveUpdates = {
  ArchivedThread: archivedThread,
  RequestedUnarchive: requestedUnarchive,
  UnarchivedThread: AppDef.update('UnarchivedThread', ($, { id }) =>
    $.evolve({
      archives: (archives) => changedArchive(archives, id, { sending: false, worktree: null }),
    }),
  ),
  FailedArchiveChange: AppDef.update('FailedArchiveChange', ($, { id, reason }) =>
    $.evolve({
      ...($.model.settings === null && { selected: id, composing: false }),
      archives: (archives) => changedArchive(archives, id, { sending: false, error: reason }),
      archiveAdvance: (plan) => (plan?.id === id ? null : plan),
    }),
  ),
  RequestedArchiveUndo: requestedArchiveUndo,
  ElapsedArchiveNotice: AppDef.update('ElapsedArchiveNotice', ($, { sequence }) =>
    $.evolve({ archiveNotice: (notice) => (notice?.sequence === sequence ? null : notice) }),
  ),
}
