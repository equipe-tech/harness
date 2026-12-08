import { ThreadId } from '@harness/contracts/ids'
import { ThreadDeletion, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { AlertDialog } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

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

const workerCopy = (workers: number) => {
  if (workers === 0) {
    return ''
  }

  return workers === 1 ? ' and its worker' : ` and its ${workers} workers`
}

const worktreeCopy = (worktree: ThreadDeletion['worktree']) => {
  if (worktree === null) {
    return undefined
  }

  switch (worktree.state) {
    case 'Clean':
      return 'Harness also deletes its worktree. The branch stays.'
    case 'UncommittedChanges':
      return 'Harness also deletes its worktree, including its uncommitted changes. The branch stays.'
    case 'UnreachableCommits':
      return 'Harness also deletes its worktree, including commits that no branch holds.'
    case 'Shared':
      return 'The worktree stays because another thread uses it.'
    case 'Unavailable':
      return 'Harness cannot inspect the worktree and keeps it.'
  }
}

const losesWork = (worktree: ThreadDeletion['worktree']) =>
  worktree?.state === 'UncommittedChanges' || worktree?.state === 'UnreachableCommits'

type DeletionActions<M> = {
  readonly closed: M
  readonly confirmed: M
}

const worktreeNotice = <M>(h: Html.H<M>, impact: ThreadDeletion | null) => {
  if (impact === null) {
    return h.p.class('dialog-description').attr('role', 'status').children('Checking the worktree…')
  }

  const copy = worktreeCopy(impact.worktree)

  return (
    copy !== undefined &&
    h.p
      .class(
        losesWork(impact.worktree) ? 'dialog-description dialog-warning' : 'dialog-description',
      )
      .children(copy)
  )
}

const deletionError = <M>(h: Html.H<M>, error: DeletionPrompt['error'] | undefined) =>
  error !== null &&
  error !== undefined &&
  h.p.class('dialog-error').attr('role', 'alert').children(threadChangeFailureText(error, 'delete'))

export const deletionDialog = <M>(
  h: Html.H<M>,
  prompt: DeletionPrompt | null,
  title: string,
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
              dialog.title(h.h2.class('dialog-title')).children('Delete thread?'),
              dialog
                .description(h.p.class('dialog-description'))
                .children(
                  `Harness permanently deletes the history of “${title}”${workerCopy(impact?.workers ?? 0)}. You can't undo this.`,
                ),
              worktreeNotice(h, impact),
              impact?.worktree && h.p.class('dialog-path').children(impact.worktree.path),
              deletionError(h, prompt?.error),
              h.div.class('dialog-actions').children(
                dialog
                  .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'secondary' }))))
                  .disabled(sending)
                  .children('Cancel'),
                h.button
                  .class(buttonClass({ variant: 'destructive' }))
                  .attrs({ type: 'button', 'aria-busy': `${sending}` })
                  .disabled(impact === null || sending)
                  .on('click', actions.confirmed)
                  .children('Delete'),
              ),
            ),
          ),
        ),
      ),
  })
}
