import { ThreadId } from '@harness/contracts/ids'
import { ThreadDeletion, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import type { DialogParts } from '#components/DialogFrame'
import { threadStatus } from '#components/ThreadStatus'

import { workspaceCall } from '../services/WorkspaceClient.ts'
import { threadChangeFailureText } from './ThreadArchive.ts'

export class GetThreadDeletion extends Command.Service<GetThreadDeletion>()(
  'workspace/GetThreadDeletion',
  { args: { id: ThreadId }, success: ThreadDeletion, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetThreadDeletion))
}

export class DeleteThread extends Command.Service<DeleteThread>()('workspace/DeleteThread', {
  args: { id: ThreadId, confirmed: ThreadDeletion },
  success: WorktreeOutcome,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.DeleteThread))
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

const workersLost = (count: number) => {
  if (count === 0) {
    return []
  }

  return [count === 1 ? 'worker' : `${count} workers`]
}

const sideChatsLost = (count: number) => {
  if (count === 0) {
    return []
  }

  return [count === 1 ? 'side chat with its history' : `${count} side chats with their history`]
}

const listed = new Intl.ListFormat('en', { type: 'conjunction' })

const consequence = (impact: ThreadDeletion | null) => {
  const lost = [
    'messages',
    'runs',
    ...workersLost(impact?.workers ?? 0),
    ...sideChatsLost(impact?.sideChats ?? 0),
  ]

  const details = `Its ${listed.format(lost)} go with it.`

  if (!impact?.room) {
    return details
  }

  const { name, posts } = impact.room
  const count = posts === 1 ? 'only post' : `${posts} posts`

  return `${details} The room of "${name}" and its ${count} go too, because no other thread is in the group.`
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

const counted = <M>(h: Html.H<M>, label: string, count = 0) =>
  count > 0 ? [fact(h, label, String(count))] : []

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
      ...counted(h, 'Workers', impact?.workers),
      ...counted(h, 'Side chats', impact?.sideChats),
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

const keptContent = <M>(h: Html.H<M>, dialog: DialogParts, kept: KeptWorktree) => [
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
  dialog: DialogParts,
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
          .children(`${consequence(impact)} This can't be undone.`),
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
  dialogFrame(h, {
    key: 'thread-deletion',
    role: 'alertdialog',
    open: prompt !== null,
    closed: prompt?.sending === true ? undefined : actions.closed,
    viewportClass: prompt?.impact?.room ? 'checkout-viewport' : 'deletion-viewport',
    popup: (dialog) =>
      dialog
        .popup(h.div.class('dialog'))
        .children(
          ...(prompt?.kept
            ? keptContent(h, dialog, prompt.kept)
            : confirmContent(h, dialog, prompt, thread, actions.confirmed)),
        ),
  })
