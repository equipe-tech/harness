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
  args: { id: ThreadId, confirmed: ThreadDeletion },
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

const KeptWorktree = WorktreeOutcome.cases.Kept

export const DeletionPrompt = Schema.Struct({
  id: ThreadId,
  impact: Schema.NullOr(ThreadDeletion),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
  kept: Schema.NullOr(KeptWorktree),
})

export type DeletionPrompt = typeof DeletionPrompt.Type

export const openedDeletion = (id: ThreadId): DeletionPrompt => ({
  id,
  impact: null,
  sending: false,
  error: null,
  kept: null,
})

export const deletedThread = (
  prompt: DeletionPrompt | null,
  id: ThreadId,
  worktree: WorktreeOutcome,
): DeletionPrompt | null => {
  if (prompt?.id !== id) {
    return prompt
  }

  return worktree._tag === 'Kept' && prompt.impact?.worktree?.state === 'Removable'
    ? { ...prompt, sending: false, kept: worktree }
    : null
}

type Thread = Pick<ThreadSummary, 'title' | 'status'>

type KeptWorktree = typeof KeptWorktree.Type

type WorktreeState = NonNullable<ThreadDeletion['worktree']>['state']

type WorktreeLoss = NonNullable<ThreadDeletion['worktree']>['losses'][number]

const consequence = (workers: number) => {
  if (workers === 0) {
    return 'Its messages and runs go with it.'
  }

  return workers === 1
    ? 'Its messages, runs, and worker go with it.'
    : `Its messages, runs, and ${workers} workers go with it.`
}

const sharedCopy: Record<Exclude<WorktreeState, 'Removable'>, string> = {
  Shared: 'The worktree stays because another thread uses it.',
  Unavailable: 'Harness cannot inspect the worktree and keeps it.',
}

const removalCopy = (losses: ReadonlyArray<WorktreeLoss>) => {
  const uncommitted = losses.includes('UncommittedChanges')
  const unreachable = losses.includes('UnreachableCommits')

  if (uncommitted && unreachable) {
    return 'Harness removes the worktree with its uncommitted changes and commits that no branch holds.'
  }

  if (uncommitted) {
    return 'Harness removes the worktree with its uncommitted changes and keeps its branch.'
  }

  return unreachable
    ? 'Harness removes the worktree with commits that no branch holds.'
    : 'Harness removes the worktree and may remove its unused automatic branch.'
}

const worktreeCopy = ({ state, losses }: NonNullable<ThreadDeletion['worktree']>) =>
  state === 'Removable' ? removalCopy(losses) : sharedCopy[state]

const keptCopy: Record<KeptWorktree['reason'], string> = {
  Shared: 'Harness kept the worktree because another thread started to use it.',
  UncommittedChanges:
    'Harness kept the worktree because its uncommitted changes no longer match what you reviewed.',
  UnreachableCommits: 'Harness kept the worktree because it gained commits that no branch holds.',
  Unavailable: 'Harness could not remove the worktree.',
}

const losesWork = (worktree: ThreadDeletion['worktree']) =>
  worktree?.state === 'Removable' && worktree.losses.length > 0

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

const changedFiles = <M>(h: Html.H<M>, worktree: NonNullable<ThreadDeletion['worktree']>) => {
  const { changes } = worktree

  if (changes === undefined) {
    return undefined
  }

  const count = changes.paths.length + changes.remaining

  return h.div
    .class('dialog-fact deletion-files')
    .children(
      h.dt(count === 1 ? 'Changed file' : `Changed files (${count})`),
      h.dd
        .class('dialog-mono')
        .children(
          ...changes.paths.map((path) =>
            h.div.class('truncate').attr('title', path).children(path),
          ),
          changes.remaining > 0 && h.div(`And ${changes.remaining} more`),
        ),
    )
}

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
      impact?.worktree && changedFiles(h, impact.worktree),
    )

const worktreeNotices = <M>(h: Html.H<M>, impact: ThreadDeletion | null) => {
  if (impact === null) {
    return [h.p.class('dialog-note').attr('role', 'status').children('Checking the worktree…')]
  }

  if (impact.worktree === null) {
    return []
  }

  return [
    h.p
      .class(losesWork(impact.worktree) ? 'dialog-note dialog-warning' : 'dialog-note')
      .children(worktreeCopy(impact.worktree)),
    impact.worktree.state === 'Removable' &&
      h.p.class('dialog-note').children('Ignored files in this worktree are also deleted.'),
  ]
}

const deletionError = <M>(h: Html.H<M>, error: DeletionPrompt['error'] | undefined) =>
  h.div
    .class('dialog-status')
    .children(
      error !== null &&
        error !== undefined &&
        h.p.attr('role', 'alert').children(threadChangeFailureText(error, 'delete')),
    )

type Dialog = Parameters<NonNullable<Parameters<typeof AlertDialog>[1]['view']>>[0]

const keptContent = <M>(h: Html.H<M>, dialog: Dialog, kept: KeptWorktree) => [
  h.div
    .class('dialog-header')
    .children(
      dialog.title(h.h2.class('dialog-title')).children('Thread deleted'),
      dialog.description(h.p.class('dialog-description')).children(keptCopy[kept.reason]),
    ),
  h.div
    .class('dialog-body')
    .children(
      h.dl.class('dialog-facts').children(fact(h, 'Worktree', shortPath(kept.path), kept.path)),
    ),
  h.div
    .class('dialog-footer')
    .children(
      h.div.class('dialog-status'),
      h.div
        .class('dialog-actions')
        .children(
          dialog
            .initialFocus(dialog.close(h.button.class(buttonClass({ variant: 'ghost' }))))
            .children('Close'),
        ),
    ),
]

const confirmContent = <M>(
  h: Html.H<M>,
  dialog: Dialog,
  prompt: DeletionPrompt | null,
  thread: Thread,
  confirmed: M,
) => {
  const impact = prompt?.impact ?? null
  const sending = prompt?.sending === true

  return [
    h.div
      .class('dialog-header')
      .children(
        dialog.title(h.h2.class('dialog-title')).children('Delete this thread?'),
        dialog
          .description(h.p.class('dialog-description'))
          .children(`${consequence(impact?.workers ?? 0)} This can't be undone.`),
      ),
    h.div.class('dialog-body').children(facts(h, thread, impact), ...worktreeNotices(h, impact)),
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
          .on('click', confirmed)
          .children('Delete thread'),
      ),
    ),
  ]
}

export const deletionDialog = <M>(
  h: Html.H<M>,
  prompt: DeletionPrompt | null,
  thread: Thread,
  actions: DeletionActions<M>,
) =>
  AlertDialog(h, {
    key: 'thread-deletion',
    props: { open: prompt !== null },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => (prompt?.sending === true ? undefined : actions.closed),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div
        .class('dialog-host')
        .children(
          dialog
            .portal(h.div)
            ?.children(
              dialog.backdrop(h.div.class('dialog-backdrop')),
              dialog
                .viewport(h.div.class('dialog-viewport deletion-viewport'))
                .children(
                  dialog
                    .popup(h.div.class('dialog'))
                    .children(
                      ...(prompt?.kept
                        ? keptContent(h, dialog, prompt.kept)
                        : confirmContent(h, dialog, prompt, thread, actions.confirmed)),
                    ),
                ),
            ),
        ),
  })
