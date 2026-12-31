import { ThreadId } from '@harness/contracts/ids'
import { ThreadDeletion, WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Command } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { confirmButton, confirmDialog } from '#components/ConfirmDialog'

import { answeredPrompt, threadPrompt, withoutPrompt } from '../deletion-prompts.ts'
import type { DeletionPrompt, ThreadPrompt } from '../deletion-prompts.ts'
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

export const openedDeletion = (id: ThreadId): ThreadPrompt => ({
  _tag: 'Thread',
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
  const prompt = threadPrompt(prompts, id)

  return worktree._tag === 'Kept' && prompt?.impact?.worktree?.state === 'Removable'
    ? answeredPrompt(prompts, { ...prompt, sending: false, kept: worktree })
    : withoutPrompt(prompts, id)
}

type KeptWorktree = typeof WorktreeOutcome.cases.Kept.Type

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

  const deleted =
    members.length === 0
      ? `${subject} will be deleted for good.`
      : `${subject} and its ${listed.format(members)} will be deleted for good.`

  if (!impact?.room) {
    return deleted
  }

  const { name, posts } = impact.room
  const count = posts === 1 ? 'only post' : `${posts} posts`

  return `${deleted} The room of “${name}” and its ${count} go too, because no other thread is in the group.`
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

type BlockingWork<M, R> = {
  readonly open: boolean
  readonly claimed: boolean
  readonly list: View.Content<M, R>
}

const deletionDetails = <M, R>(
  h: Html.H<M>,
  impact: ThreadDeletion | null,
  work: BlockingWork<M, R> | undefined,
) => {
  const details = worktreeDetails(h, impact)

  return work ? [...(details ?? []), work.list] : details
}

const deletionFailure = (
  error: ThreadPrompt['error'] | undefined,
  work: { readonly claimed: boolean } | undefined,
) => {
  const settled = error === 'CaptainHasWork' && work?.claimed !== true

  return error && !settled ? threadChangeFailureText(error, 'delete') : undefined
}

export const deletionDialog = <M, R = never>(
  h: Html.H<M>,
  prompt: ThreadPrompt | null,
  title: string | undefined,
  actions: DeletionActions<M>,
  work?: BlockingWork<M, R>,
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

  return confirmDialog<M, R>(h, {
    ...frame,
    title: 'Delete this thread?',
    description: consequence(title, impact),
    details: deletionDetails(h, impact, work),
    error: deletionFailure(prompt?.error, work),
    action: confirmButton(h, {
      label: 'Delete thread',
      confirmed: actions.confirmed,
      destructive: true,
      disabled: impact === null || work?.open === true,
    }),
  })
}
