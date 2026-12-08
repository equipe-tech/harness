import { ThreadId } from '@harness/contracts/ids'
import { ThreadDeletion, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { AlertDialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { threadStatus } from '#components/ThreadStatus'

import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { threadChangeFailureText } from './ThreadArchive.ts'

export class GetThreadDeletion extends Command.Service<GetThreadDeletion>()(
  'workspace/GetThreadDeletion',
  { args: { id: ThreadId }, success: ThreadDeletion, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.GetThreadDeletion(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class DeleteThread extends Command.Service<DeleteThread>()('workspace/DeleteThread', {
  args: { id: ThreadId },
  success: WorktreeOutcome,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.DeleteThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export const DeletionPrompt = Schema.Struct({
  id: ThreadId,
  impact: Schema.NullOr(ThreadDeletion),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type DeletionPrompt = typeof DeletionPrompt.Type

export const openedDeletion = (id: ThreadId): DeletionPrompt => ({
  id,
  impact: null,
  sending: false,
  error: null,
})

type Thread = Pick<ThreadSummary, 'title' | 'status'>

const consequence = (workers: number) => {
  if (workers === 0) {
    return 'Its messages and runs go with it.'
  }

  return workers === 1
    ? 'Its messages, runs, and worker go with it.'
    : `Its messages, runs, and ${workers} workers go with it.`
}

const worktreeCopy: Record<NonNullable<ThreadDeletion['worktree']>['state'], string> = {
  Clean: 'Harness removes the worktree and keeps its branch.',
  UncommittedChanges:
    'Harness removes the worktree with its uncommitted changes and keeps its branch.',
  UnreachableCommits: 'Harness removes the worktree with commits that no branch holds.',
  Shared: 'The worktree stays because another thread uses it.',
  Unavailable: 'Harness cannot inspect the worktree and keeps it.',
}

const losesWork = (worktree: ThreadDeletion['worktree']) =>
  worktree?.state === 'UncommittedChanges' || worktree?.state === 'UnreachableCommits'

const shortPath = (path: string) => path.split('/').filter(Boolean).slice(-2).join('/')

type DeletionActions<M> = {
  readonly closed: M
  readonly confirmed: M
}

const fact = <M>(h: Html.H<M>, label: string, value: string, full?: string) =>
  h.div.class('dialog-fact').children(
    h.dt(label),
    h.dd
      .class(full === undefined ? 'truncate' : 'dialog-mono truncate')
      .attr('title', full)
      .children(value),
  )

const facts = <M>(h: Html.H<M>, thread: Thread, impact: ThreadDeletion | null) =>
  h.dl
    .class('dialog-facts')
    .children(
      h.div
        .class('dialog-subject')
        .children(threadStatus(h, thread.status), h.dd.class('truncate').children(thread.title)),
      impact !== null && impact.workers > 0 && fact(h, 'Workers', String(impact.workers)),
      impact?.worktree &&
        fact(h, 'Worktree', shortPath(impact.worktree.path), impact.worktree.path),
    )

const worktreeNotice = <M>(h: Html.H<M>, impact: ThreadDeletion | null) => {
  if (impact === null) {
    return h.p.class('dialog-note').attr('role', 'status').children('Checking the worktree…')
  }

  return (
    impact.worktree !== null &&
    h.p
      .class(losesWork(impact.worktree) ? 'dialog-note dialog-warning' : 'dialog-note')
      .children(worktreeCopy[impact.worktree.state])
  )
}

const deletionError = <M>(h: Html.H<M>, error: DeletionPrompt['error'] | undefined) =>
  h.div
    .class('dialog-status')
    .children(
      error !== null &&
        error !== undefined &&
        h.p.attr('role', 'alert').children(threadChangeFailureText(error, 'delete')),
    )

export const deletionDialog = <M>(
  h: Html.H<M>,
  prompt: DeletionPrompt | null,
  thread: Thread,
  actions: DeletionActions<M>,
) => {
  const impact = prompt?.impact ?? null
  const sending = prompt?.sending === true

  return AlertDialog(h, {
    key: 'thread-deletion',
    props: { open: prompt !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => (sending ? undefined : actions.closed),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('dialog-host').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dialog-backdrop')),
          dialog.viewport(h.div.class('dialog-viewport')).children(
            dialog.popup(h.div.class('dialog')).children(
              h.div
                .class('dialog-header')
                .children(
                  dialog.title(h.h2.class('dialog-title')).children('Delete this thread?'),
                  dialog
                    .description(h.p.class('dialog-description'))
                    .children(`${consequence(impact?.workers ?? 0)} This can't be undone.`),
                ),
              h.div
                .class('dialog-body')
                .children(facts(h, thread, impact), worktreeNotice(h, impact)),
              h.div.class('dialog-footer').children(
                deletionError(h, prompt?.error),
                h.div.class('dialog-actions').children(
                  dialog
                    .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
                    .disabled(sending)
                    .children('Cancel'),
                  h.button
                    .class(buttonClass({ variant: 'destructive' }))
                    .attrs({ type: 'button', 'aria-busy': `${sending}` })
                    .disabled(impact === null || sending)
                    .on('click', actions.confirmed)
                    .children('Delete thread'),
                ),
              ),
            ),
          ),
        ),
      ),
  })
}
