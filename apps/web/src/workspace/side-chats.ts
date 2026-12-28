import { ThreadId } from '@harness/contracts/ids'
import { SideChatChange } from '@harness/contracts/side-chat'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Function, Schema } from 'effect'
import { Html } from 'effect/ui/html'

import type { ArchiveChange } from './components/ThreadArchive.ts'
import { unsentSide } from './side-start.ts'
import type { SideStart } from './side-start.ts'
import { deletingThread } from './thread-changes.ts'
import type { ThreadChange } from './thread-changes.ts'
import type { ThreadDraft } from './thread-draft.ts'
import { hasParent, isArchived, isSideChat, unreadResult } from './thread-summary.ts'

export const SideChatsTab = Html.ref('SideChatsTab', 'button')

const PendingChange = Schema.Struct({
  change: SideChatChange,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

const SideChatDeletion = Schema.Struct({
  id: ThreadId,
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type SideChatDeletion = typeof SideChatDeletion.Type

export const SideChatState = Schema.Struct({
  changes: Schema.Record(Schema.String, PendingChange),
  deletion: Schema.NullOr(SideChatDeletion),
  promoted: Schema.NullOr(Schema.Struct({ id: ThreadId, navigation: Schema.Natural })),
  opening: Schema.NullOr(ThreadId),
})

export type SideChatState = typeof SideChatState.Type

export const initialSideChats: SideChatState = {
  changes: {},
  deletion: null,
  promoted: null,
  opening: null,
}

export const waitsForRun = (change: SideChatChange) =>
  change._tag === 'OpenAsThread' || change._tag === 'SetAccess'

export const hostsSideChats = (thread: ThreadSummary, change?: ArchiveChange) =>
  !thread.starting && !hasParent(thread) && !isArchived(thread, change)

export type SideChatEntry = {
  readonly id: ThreadId
  readonly title: string
  readonly status: ThreadSummary['status']
  readonly access: SideChatAccess
  readonly finished: boolean
  readonly unsent: boolean
  readonly gone: boolean
  readonly summary: ThreadSummary | undefined
}

type Drafts = Readonly<Record<string, ThreadDraft>>

const listedEntry = (thread: ThreadSummary): ReadonlyArray<SideChatEntry> =>
  thread.sideChat === undefined
    ? []
    : [
        {
          id: thread.id,
          title: thread.title,
          status: thread.status,
          access: thread.sideChat.access,
          finished: thread.sideChat.finishedAt !== undefined,
          unsent: false,
          gone: false,
          summary: thread,
        },
      ]

const newTitle = 'New side chat'

const draftStatus = ({ started, gone }: SideStart, sending: boolean) => {
  if (gone) {
    return 'Failed'
  }

  return sending || started ? 'Running' : 'Idle'
}

const unansweredEntry = (
  entry: SideChatEntry,
  draft: Pick<ThreadDraft, 'side' | 'sending'> | undefined,
): SideChatEntry => {
  if (!draft || unsentSide(draft.side) === undefined) {
    return entry
  }

  return draft.sending
    ? { ...entry, title: newTitle, status: 'Running', unsent: true }
    : { ...entry, unsent: true }
}

const draftEntry = (
  parent: ThreadId,
  [id, { side, sending }]: readonly [string, ThreadDraft],
): ReadonlyArray<SideChatEntry> =>
  side?.parent === parent
    ? [
        {
          id: ThreadId.make(id),
          title: newTitle,
          status: draftStatus(side, sending),
          access: side.access,
          finished: false,
          unsent: side.started !== true,
          gone: side.gone === true,
          summary: undefined,
        },
      ]
    : []

export const sideChatsOf = (
  { threads }: Workspace,
  drafts: Drafts,
  changes: ReadonlyArray<ThreadChange>,
  parent: ThreadId,
  deleting?: ThreadId,
): ReadonlyArray<SideChatEntry> => {
  const listed = new Set<string>(threads.map(({ id }) => id))

  return [
    ...threads
      .filter((thread) => thread.coordinator === parent && isSideChat(thread))
      .toSorted((left, right) => (left.position ?? 0) - (right.position ?? 0))
      .flatMap(listedEntry)
      .map((entry) => unansweredEntry(entry, drafts[entry.id])),
    ...Object.entries(drafts)
      .filter(([id]) => !listed.has(id))
      .flatMap((entry) => draftEntry(parent, entry)),
  ].filter(({ id }) => id === deleting || !deletingThread(changes, id))
}

type SideStatus = Exclude<ThreadSummary['status'], 'Idle'>

const priority: ReadonlyArray<SideStatus> = ['Waiting', 'Failed', 'Done', 'Running']

const shownStatus = (thread: ThreadSummary): SideStatus | undefined => {
  if (thread.status === 'Idle' || (thread.status === 'Failed' && !unreadResult(thread))) {
    return undefined
  }

  return thread.status
}

export const sideStatuses = Function.memoize((threads: Workspace['threads']) => {
  const statuses = new Map<ThreadId, SideStatus>()

  for (const thread of threads) {
    const status = isSideChat(thread) && !isArchived(thread) ? shownStatus(thread) : undefined

    if (status === undefined || thread.coordinator === undefined) {
      continue
    }

    const current = statuses.get(thread.coordinator)

    if (current === undefined || priority.indexOf(status) < priority.indexOf(current)) {
      statuses.set(thread.coordinator, status)
    }
  }

  return statuses
})

export const sideStatusLabel: Record<SideStatus, string> = {
  Waiting: 'Side chat waiting for you',
  Failed: 'Side chat failed',
  Done: 'Side chat has a new result',
  Running: 'Side chat running',
}

export type { SideStatus }
