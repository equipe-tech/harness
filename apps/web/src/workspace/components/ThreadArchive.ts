import { ThreadId } from '@harness/contracts/ids'
import { ArchiveReceipt, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, Schema, Semaphore } from 'effect'
import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'

import { counted } from '../count-label.ts'
import {
  WorkspaceClient,
  requireServerSupport,
  workspaceFailure,
} from '../services/WorkspaceClient.ts'

const concurrentArchiveRequests = 3

export class ArchiveThread extends Command.Service<ArchiveThread>()('workspace/ArchiveThread', {
  args: { id: ThreadId, completedRevision: Schema.optionalKey(Schema.NonEmptyString) },
  success: ArchiveReceipt,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const requests = yield* Semaphore.make(concurrentArchiveRequests)

      return ({ id, completedRevision }) =>
        requests.withPermit(
          completedRevision === undefined
            ? client
                .ArchiveThread({ id, withRevision: true })
                .pipe(Effect.mapError(workspaceFailure))
            : requireServerSupport(client.ArchiveCompletedThread({ id, completedRevision })),
        )
    }),
  )
}

export class UnarchiveThread extends Command.Service<UnarchiveThread>()(
  'workspace/UnarchiveThread',
  { args: { id: ThreadId }, success: Schema.Natural, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const requests = yield* Semaphore.make(concurrentArchiveRequests)

      return ({ id }) =>
        requests.withPermit(
          client
            .UnarchiveThread({ id, withRevision: true })
            .pipe(Effect.mapError(workspaceFailure)),
        )
    }),
  )
}

const ArchiveTarget = Schema.NullOr(Schema.Literals(['Archived', 'Active']))

export const ArchiveChange = Schema.Struct({
  sending: Schema.Boolean,
  target: ArchiveTarget,
  previousTarget: ArchiveTarget,
  revision: Schema.NullOr(Schema.Natural),
  worktree: Schema.NullOr(WorktreeOutcome),
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ArchiveChange = typeof ArchiveChange.Type

export const idleArchiveChange: ArchiveChange = {
  sending: false,
  target: null,
  previousTarget: null,
  revision: null,
  worktree: null,
  error: null,
}

export const changedArchive = (
  archives: Readonly<Record<string, ArchiveChange>>,
  id: ThreadId,
  change: Partial<ArchiveChange>,
) => ({ ...archives, [id]: { ...(archives[id] ?? idleArchiveChange), ...change } })

export const startedArchiveChange = (
  archives: Readonly<Record<string, ArchiveChange>>,
  id: ThreadId,
  target: NonNullable<ArchiveChange['target']>,
): Readonly<Record<string, ArchiveChange>> | undefined => {
  const current = archives[id] ?? idleArchiveChange

  return current.sending || current.target === target
    ? undefined
    : changedArchive(archives, id, {
        sending: true,
        target,
        previousTarget: current.target,
        worktree: target === 'Archived' ? null : current.worktree,
        error: null,
      })
}

export const withoutArchiveError = (
  archives: Readonly<Record<string, ArchiveChange>>,
  id: ThreadId,
) =>
  (archives[id]?.error ?? null) === null ? archives : changedArchive(archives, id, { error: null })

export const ArchiveRecovery = Schema.Struct({
  id: ThreadId,
  advanced: Schema.Boolean,
  destination: Schema.NullOr(ThreadId),
})

export const ArchiveNotice = Schema.Struct({
  threads: Schema.NonEmptyArray(Schema.Struct({ id: ThreadId, title: Schema.String })),
  reopens: Schema.NullOr(ThreadId),
  sequence: Schema.Natural,
})

export type ArchiveNotice = typeof ArchiveNotice.Type

export const archiveNoticeDuration = '6 seconds'

export const withoutNoticed = (notice: ArchiveNotice | null, id: ThreadId) => {
  const threads = notice?.threads.filter((thread) => thread.id !== id) ?? []

  return notice && Arr.isArrayNonEmpty(threads) ? { ...notice, threads } : null
}

const noticed = ({ threads }: ArchiveNotice) =>
  threads.length === 1 ? threads[0].title : counted(threads.length, 'thread')

type ArchiveNoticeState = {
  readonly archiving: number
  readonly notice: ArchiveNotice | null
  readonly captain: boolean
}

export const archiveNotice = <M>(
  h: Html.H<M>,
  { archiving, notice, captain }: ArchiveNoticeState,
  undo: M,
) =>
  h.div
    .class('archive-notice')
    .attr('role', 'status')
    .children(
      archiving > 0 &&
        h.span.class('truncate').children(`Archiving ${counted(archiving, 'thread')}…`),
      archiving === 0 &&
        notice !== null && [
          h.span.class('truncate').children(`Archived ${noticed(notice)}`),
          h.span.attr('aria-hidden', 'true').children('·'),
          h.button
            .class(buttonClass({ variant: 'link', size: 'xs' }))
            .attrs({
              type: 'button',
              ...(captain && describedHint('The captain role does not come back')),
            })
            .on('click', undo)
            .children(captain ? 'Unarchive' : 'Undo'),
        ],
    )

export const inheritorOpenRunText =
  'A thread opened from one of its side chats is running or waiting for you. Stop that thread first.'

export const threadChangeFailureText = (
  reason: WorkspaceError['reason'],
  change: 'archive' | 'delete',
) => {
  switch (reason) {
    case 'OpenRun':
      return `Stop the run before you ${change} this thread.`
    case 'InheritorOpenRun':
      return inheritorOpenRunText
    case 'DeletionChanged':
      return 'This thread changed. Review it and confirm again.'
    case 'CaptainHasWork':
      return `This captain has open work. Cancel or discard it before you ${change} the thread.`
    case 'ServerOutdated':
      return 'Not archived. Update the Harness server to archive completed threads.'
    case 'Busy':
      return 'This thread is busy. Try again in a moment.'
    case 'Unauthorized':
      return 'Unlock Harness again to change this thread.'
    case 'ReadOnly':
      return 'This workspace is read-only.'
    default:
      return 'Could not change this thread. Try again.'
  }
}
