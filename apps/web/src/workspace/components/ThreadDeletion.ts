import { ThreadId } from '@harness/contracts/ids'
import { ThreadDeletion, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Command } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { confirmButton, confirmDialog } from '#components/ConfirmDialog'

import { answeredPrompt, withoutPrompt } from '../deletion-prompts.ts'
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
  prompts: ReadonlyArray<DeletionPrompt>,
  id: ThreadId,
  worktree: WorktreeOutcome,
): ReadonlyArray<DeletionPrompt> => {
  const prompt = prompts.find((entry) => entry.id === id)

  return worktree._tag === 'Kept' && prompt?.impact?.worktree?.state === 'Removable'
    ? answeredPrompt(prompts, { ...prompt, sending: false, kept: worktree })
    : withoutPrompt(prompts, id)
}

type KeptWorktree = typeof KeptWorktree.Type

type Worktree = NonNullable<ThreadDeletion['worktree']>

const listed = new Intl.ListFormat('en', { type: 'conjunction' })

const owned = (count: number, one: string, many: string) => {
  if (count === 0) {
    return []
  }

  return [count === 1 ? one : `${count} ${many}`]
}

const consequence = (title: string | undefined, impact: ThreadDeletion | null) => {
  const subject = title === undefined ? 'This thread' : `“${title}”`

  const members = [
    ...owned(impact?.workers ?? 0, 'worker', 'workers'),
    ...owned(impact?.sideChats ?? 0, 'side chat', 'side chats'),
  ]

  return members.length === 0
    ? `${subject} will be deleted for good.`
    : `${subject} and its ${listed.format(members)} will be deleted for good.`
}

const uncommitted = ({ changes }: Worktree) => {
  const count = changes === undefined ? 0 : changes.paths.length + changes.remaining

  return count === 0
    ? ['uncommitted changes']
    : owned(count, '1 uncommitted file', 'uncommitted files')
}

const discarded = (worktree: Worktree) =>
  listed.format([
    ...(worktree.losses.includes('UncommittedChanges') ? uncommitted(worktree) : []),
    ...(worktree.losses.includes('UnreachableCommits') ? ['commits that no branch holds'] : []),
    'any ignored files',
  ])

const keptCopy: Record<KeptWorktree['reason'], string> = {
  Shared: 'Harness kept the worktree because another thread started to use it.',
  UncommittedChanges:
    'Harness kept the worktree because its uncommitted changes no longer match what you reviewed.',
  UnreachableCommits: 'Harness kept the worktree because it gained commits that no branch holds.',
  Unavailable: 'Harness could not remove the worktree.',
}

type DeletionActions<M> = {
  readonly closed: M
  readonly confirmed: M
}

const changedFiles = <M>(h: Html.H<M>, { changes }: Worktree) =>
  changes &&
  h.details
    .class('dialog-files')
    .children(
      h.summary.children('Show files'),
      h.ul.children(
        ...changes.paths.map((path) => h.li.class('truncate').attr('title', path).children(path)),
        changes.remaining > 0 && h.li.children(`And ${changes.remaining} more`),
      ),
    )

const worktreeDetails = <M>(h: Html.H<M>, impact: ThreadDeletion | null) => {
  if (impact === null) {
    return [h.p.class('dialog-note').attr('role', 'status').children('Checking the worktree…')]
  }

  const { worktree } = impact

  switch (worktree?.state) {
    case 'Removable':
      return [
        h.p
          .class(worktree.losses.length > 0 ? 'dialog-note dialog-warning' : 'dialog-note')
          .children(`Its worktree goes too, with ${discarded(worktree)}.`),
        changedFiles(h, worktree),
      ]
    case 'Unavailable':
      return [
        h.p.class('dialog-note').children('Its worktree stays because Harness cannot inspect it.'),
      ]
    default:
      return undefined
  }
}

export const deletionDialog = <M>(
  h: Html.H<M>,
  prompt: DeletionPrompt | null,
  title: string | undefined,
  actions: DeletionActions<M>,
) => {
  const frame = { key: 'thread-deletion', open: prompt !== null, closed: actions.closed }

  if (prompt?.kept) {
    return confirmDialog(h, {
      ...frame,
      title: 'Thread deleted',
      description: keptCopy[prompt.kept.reason],
      details: [h.p.class('dialog-mono').children(prompt.kept.path)],
      cancel: { label: 'Close' },
    })
  }

  const impact = prompt?.impact ?? null

  return confirmDialog(h, {
    ...frame,
    title: 'Delete this thread?',
    description: consequence(title, impact),
    details: worktreeDetails(h, impact),
    error: prompt?.error && threadChangeFailureText(prompt.error, 'delete'),
    action: confirmButton(h, {
      label: 'Delete thread',
      confirmed: actions.confirmed,
      destructive: true,
      disabled: impact === null,
    }),
  })
}
