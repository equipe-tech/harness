import { RunId, ThreadId } from '@harness/contracts/ids'
import { MergeMethod, PullRequestTarget } from '@harness/contracts/pull-request'
import type { LinkedPullRequest } from '@harness/contracts/pull-request'
import type { DiffFile } from '@harness/contracts/pull-request-detail'
import { Record, Schema } from 'effect'

import { rowLimit } from './diff-lines.ts'

const PagePopover = Schema.Literals(['Stack', 'Merge', 'Reviewers', 'ReviewStep', 'Activity'])

export type PagePopover = typeof PagePopover.Type

export const PagePopoverChoice = Schema.NullOr(PagePopover)

export const LineRange = Schema.Struct({
  path: Schema.NonEmptyString,
  side: Schema.Literals(['Before', 'After']),
  from: Schema.Int,
  to: Schema.Int,
})

export type LineRange = typeof LineRange.Type

const CommentLocation = Schema.Struct({ selection: LineRange, alsoPost: Schema.Boolean })

const PageChange = Schema.Struct({
  slot: Schema.String,
  sequence: Schema.Natural,
  status: Schema.Literals(['Pending', 'Failed']),
  detail: Schema.String,
  line: Schema.optionalKey(CommentLocation),
})

const ConfirmedAutoMerge = Schema.Struct({
  slot: Schema.String,
  method: Schema.NullOr(MergeMethod),
  observedAt: Schema.Number,
})

export const DiffReveal = Schema.Struct({
  request: Schema.Natural,
  block: Schema.Literals(['start', 'nearest']),
})

export const ActivityFilter = Schema.Literals(['All', 'Conversation', 'Unresolved', 'Commits'])

export type ActivityFilter = typeof ActivityFilter.Type

export const PullRequestPage = Schema.Struct({
  shown: Schema.NullOr(Schema.Struct({ id: ThreadId, target: PullRequestTarget })),
  run: Schema.NullOr(Schema.Struct({ owner: ThreadId, id: ThreadId, runId: RunId })),
  popover: PagePopoverChoice,
  file: Schema.NullOr(Schema.String),
  reveal: DiffReveal,
  rows: Schema.Record(Schema.String, Schema.Natural),
  folds: Schema.Record(Schema.String, Schema.Boolean),
  entries: Schema.Record(Schema.String, Schema.Boolean),
  collapsed: Schema.Record(Schema.String, Schema.Boolean),
  folders: Schema.Record(Schema.String, Schema.Boolean),
  tree: Schema.NullOr(Schema.Boolean),
  selection: Schema.NullOr(LineRange),
  selectedPatch: Schema.NullOr(
    Schema.Struct({
      id: ThreadId,
      cwd: Schema.String,
      patch: Schema.String,
    }),
  ),
  alsoPost: Schema.Boolean,
  reply: Schema.NullOr(Schema.String),
  focused: Schema.NullOr(Schema.String),
  checks: Schema.Boolean,
  activity: ActivityFilter,
  older: Schema.Boolean,
  texts: Schema.Record(Schema.String, Schema.String),
  viewed: Schema.Record(Schema.String, Schema.Boolean),
  changes: Schema.Array(PageChange),
  autoMerge: Schema.NullOr(ConfirmedAutoMerge),
  sequence: Schema.Natural,
  revision: Schema.Natural,
})

export type PullRequestPage = typeof PullRequestPage.Type

export const clearedDiffSelection = {
  selection: null,
  selectedPatch: null,
  alsoPost: false,
}

const unopenedPage = {
  run: null,
  popover: null,
  file: null,
  rows: {},
  folds: {},
  entries: {},
  collapsed: {},
  folders: {},
  ...clearedDiffSelection,
  reply: null,
  focused: null,
  checks: false,
  activity: 'All' as const,
  older: false,
}

export const emptyPullRequestPage: PullRequestPage = {
  ...unopenedPage,
  shown: null,
  reveal: { request: 0, block: 'start' },
  tree: null,
  texts: {},
  viewed: {},
  changes: [],
  autoMerge: null,
  sequence: 0,
  revision: 0,
}

export const openedPage = (
  page: PullRequestPage,
  shown: PullRequestPage['shown'],
): PullRequestPage => ({
  ...page,
  ...unopenedPage,
  shown,
})

export const entryOpen = ({ entries }: PullRequestPage, ids: ReadonlyArray<string>) =>
  ids.some((id) => entries[id] === true)

export const toggledEntry = (
  page: PullRequestPage,
  ids: ReadonlyArray<string>,
  open: boolean,
): PullRequestPage => ({
  ...page,
  entries: { ...page.entries, ...Object.fromEntries(ids.map((id) => [id, open])) },
  reply: !open && page.reply !== null && ids.includes(page.reply) ? null : page.reply,
})

export const openedReply = (page: PullRequestPage, id: string | null): PullRequestPage => ({
  ...(id === null ? page : toggledEntry(page, [id], true)),
  reply: id,
})

export const commentSlot = (key: string) => `comment:${key}`

export const replySlot = (conversation: string) => `reply:${conversation}`

export const resolveSlot = (conversation: string) => `resolve:${conversation}`

export const lineSlot = (id: ThreadId, key: string | undefined) => `line:${id}:${key ?? 'local'}`

export const actionSlot = (key: string) => `action:${key}`

export const viewedSlot = (key: string, path: string) => `viewed:${key}:${path}`

export const changeOf = ({ changes }: PullRequestPage, slot: string) =>
  changes.find((change) => change.slot === slot)

export const sendingChange = (page: PullRequestPage, slot: string) =>
  changeOf(page, slot)?.status === 'Pending'

const recordedChange = (page: PullRequestPage, entry: typeof PageChange.Type): PullRequestPage => ({
  ...page,
  sequence: page.sequence + 1,
  changes: [...page.changes.filter((change) => change.slot !== entry.slot), entry],
})

export const startedChange = (
  page: PullRequestPage,
  slot: string,
  line?: typeof CommentLocation.Type,
): PullRequestPage => ({
  ...recordedChange(page, {
    slot,
    sequence: page.sequence,
    status: 'Pending',
    detail: '',
    ...(line && { line }),
  }),
  popover: null,
})

export const failedLine = (
  page: PullRequestPage,
  slot: string,
  line: typeof CommentLocation.Type,
  detail: string,
) => recordedChange(page, { slot, sequence: page.sequence, status: 'Failed', detail, line })

export const settledChange = (
  page: PullRequestPage,
  sequence: number,
  error: string | null,
): PullRequestPage => ({
  ...page,
  changes:
    error === null
      ? page.changes.filter((change) => change.sequence !== sequence)
      : page.changes.map((change) =>
          change.sequence === sequence
            ? { ...change, status: 'Failed' as const, detail: error }
            : change,
        ),
})

export const withoutLineFailure = (page: PullRequestPage, slot: string) => {
  const change = changeOf(page, slot)

  return change?.line && change.status === 'Failed'
    ? settledChange(page, change.sequence, null)
    : page
}

export const toggledPost = (page: PullRequestPage, slot: string | undefined): PullRequestPage => {
  if (slot === undefined || sendingChange(page, slot)) {
    return page
  }

  const alsoPost = !page.alsoPost

  return {
    ...page,
    alsoPost,
    changes: page.changes.map((change) =>
      change.slot === slot && change.line
        ? { ...change, line: { ...change.line, alsoPost } }
        : change,
    ),
  }
}

export const withoutText = (page: PullRequestPage, slot: string, sent: string): PullRequestPage =>
  page.texts[slot]?.trim() === sent ? { ...page, texts: Record.remove(page.texts, slot) } : page

export const selectedLines = (
  selection: LineRange | null,
  {
    path,
    side,
    line,
    extend,
  }: Pick<LineRange, 'path' | 'side'> & {
    readonly line: number
    readonly extend: boolean
  },
): LineRange => {
  if (extend && selection?.path === path && selection.side === side) {
    return {
      path,
      side,
      from: Math.min(selection.from, line),
      to: line < selection.from ? selection.to : line,
    }
  }

  return { path, side, from: line, to: line }
}

export const foldOf = ({ folds }: PullRequestPage, path: string) =>
  Object.hasOwn(folds, path) ? folds[path] : undefined

export const rowsOf = ({ rows }: PullRequestPage, path: string) =>
  (Object.hasOwn(rows, path) ? rows[path] : undefined) ?? rowLimit

export const markedViewed = (
  page: PullRequestPage,
  slot: string,
  path: string,
  viewed: boolean,
): PullRequestPage => {
  const fold = foldOf(page, path)
  const collapsed = Record.remove(page.collapsed, slot)

  return {
    ...page,
    viewed: { ...page.viewed, [slot]: viewed },
    folds: Record.remove(page.folds, path),
    collapsed: fold === undefined ? collapsed : { ...collapsed, [slot]: fold },
  }
}

export const settledViewed = (
  page: PullRequestPage,
  slot: string,
  path: string,
  refused: boolean,
  viewed: boolean,
): PullRequestPage => {
  const fold = page.collapsed[slot]
  const settled = { ...page, collapsed: Record.remove(page.collapsed, slot) }

  if (!refused) {
    return settled
  }

  return {
    ...settled,
    viewed: { ...page.viewed, [slot]: !viewed },
    folds:
      fold === undefined || foldOf(page, path) !== undefined
        ? page.folds
        : { ...page.folds, [path]: fold },
  }
}

export const isViewed = ({ viewed }: PullRequestPage, key: string, file: DiffFile) =>
  viewed[viewedSlot(key, file.path)] ?? file.viewed ?? false

export type ShownPullRequest = {
  readonly target: PullRequestTarget
  readonly linked: LinkedPullRequest | undefined
}

export const revealedFile = (
  page: PullRequestPage,
  path: string,
  block: typeof DiffReveal.Type.block,
): PullRequestPage => ({
  ...page,
  file: path,
  reveal: { request: page.reveal.request + 1, block },
})
