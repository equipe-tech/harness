import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'

import { selectableThread } from './sidebar-selection.ts'

export type MentionScope = {
  readonly threads: ReadonlyArray<ThreadSummary>
  readonly project: string
  readonly from: ThreadId | null
  readonly leaving?: ReadonlyArray<ThreadId>
}

type Named = { readonly name: string; readonly activity: number }

type NamedThread = Named & { readonly thread: ThreadSummary }

type NamedGroup = Named & {
  readonly group: NonNullable<ThreadSummary['group']>
  readonly count: number
}

type MentionCatalog = {
  readonly project: string
  readonly rows: ReadonlyArray<ThreadSummary>
  readonly threads: Map<string, NamedThread>
  readonly groups: Map<string, NamedGroup>
}

const sectionLimit = 5

export const foldedName = (name: string) =>
  name
    .normalize('NFD')
    .replaceAll(/\p{M}+/gu, '')
    .toLowerCase()

const isNamed = ({ name }: Named) => name.trim() !== ''

const mentionable = (thread: ThreadSummary, project: string) =>
  thread.project === project && selectableThread(thread)

const replaces = (before: ThreadSummary | undefined, thread: ThreadSummary) =>
  before?.id === thread.id &&
  Equal.equals(before.group, thread.group) &&
  (before.lastActivityAt ?? 0) <= (thread.lastActivityAt ?? 0)

const replacedRows = (
  { rows }: MentionCatalog,
  threads: ReadonlyArray<ThreadSummary>,
  project: string,
) => {
  const replaced: Array<{ readonly index: number; readonly thread: ThreadSummary }> = []
  let index = 0

  for (const thread of threads) {
    if (mentionable(thread, project)) {
      if (rows[index] !== thread) {
        if (!replaces(rows[index], thread)) {
          return undefined
        }

        replaced.push({ index, thread })
      }

      index += 1
    }
  }

  return index === rows.length ? replaced : undefined
}

const threadEntry = (thread: ThreadSummary, previous: NamedThread | undefined): NamedThread => {
  if (previous?.thread === thread) {
    return previous
  }

  return {
    thread,
    name: previous?.thread.title === thread.title ? previous.name : foldedName(thread.title),
    activity: thread.lastActivityAt ?? 0,
  }
}

const withMember = (
  current: NamedGroup | undefined,
  group: NamedGroup['group'],
  activity: number,
  previous: NamedGroup | undefined,
): NamedGroup =>
  current === undefined
    ? {
        group,
        name: previous?.group.name === group.name ? previous.name : foldedName(group.name),
        activity,
        count: 1,
      }
    : { ...current, activity: Math.max(current.activity, activity), count: current.count + 1 }

const catalogOf = (
  { threads: listed, project }: MentionScope,
  previous: MentionCatalog | undefined,
): MentionCatalog => {
  const rows: Array<ThreadSummary> = []
  const threads = new Map<string, NamedThread>()
  const groups = new Map<string, NamedGroup>()

  for (const thread of listed) {
    if (!mentionable(thread, project)) {
      continue
    }

    const entry = threadEntry(thread, previous?.threads.get(thread.id))
    const { group } = thread

    rows.push(thread)

    threads.set(thread.id, entry)

    if (group !== undefined) {
      groups.set(
        group.id,
        withMember(groups.get(group.id), group, entry.activity, previous?.groups.get(group.id)),
      )
    }
  }

  return { project, rows, threads, groups }
}

const patched = (
  { project, rows, threads, groups }: MentionCatalog,
  replaced: NonNullable<ReturnType<typeof replacedRows>>,
): MentionCatalog => {
  const next = [...rows]

  for (const { index, thread } of replaced) {
    const entry = threadEntry(thread, threads.get(thread.id))
    const group = thread.group && groups.get(thread.group.id)

    next[index] = thread

    threads.set(thread.id, entry)

    if (group !== undefined && entry.activity > group.activity) {
      groups.set(group.group.id, { ...group, activity: entry.activity })
    }
  }

  return { project, rows: next, threads, groups }
}

const updatedCatalog = (scope: MentionScope, previous: MentionCatalog | undefined) => {
  const replaced = previous && replacedRows(previous, scope.threads, scope.project)

  if (previous === undefined || replaced === undefined) {
    return catalogOf(scope, previous)
  }

  return replaced.length === 0 ? previous : patched(previous, replaced)
}

let latest:
  | { readonly listed: ReadonlyArray<ThreadSummary>; readonly catalog: MentionCatalog }
  | undefined

const mentionCatalog = (scope: MentionScope): MentionCatalog => {
  const { threads, project } = scope
  const previous = latest?.catalog.project === project ? latest : undefined

  if (previous?.listed === threads) {
    return previous.catalog
  }

  const catalog = updatedCatalog(scope, previous?.catalog)

  latest = { listed: threads, catalog }

  return catalog
}

const withheld = ({ threads }: MentionCatalog, { from, leaving = [] }: MentionScope) => {
  const ids = new Set<string>(from === null ? leaving : [from, ...leaving])
  const members = new Map<string, number>()

  for (const id of ids) {
    const group = threads.get(id)?.thread.group?.id

    if (group !== undefined) {
      members.set(group, (members.get(group) ?? 0) + 1)
    }
  }

  return { ids, members }
}

const offeredCount = ({ members }: ReturnType<typeof withheld>, { group, count }: NamedGroup) =>
  count - (members.get(group.id) ?? 0)

export const nameRank = (name: string, query: string) => {
  if (name.startsWith(query)) {
    return name.length === query.length ? 0 : 1
  }

  return name.includes(query) ? 2 : undefined
}

export const leadingRank = 1

type Match<A> = { readonly entry: A; readonly rank: number }

const precedes = (left: Match<Named>, right: Match<Named>) =>
  left.rank < right.rank || (left.rank === right.rank && left.entry.activity > right.entry.activity)

const bestMatches = <A extends Named>(
  entries: Iterable<A>,
  query: string,
  offered: (entry: A) => boolean,
): ReadonlyArray<Match<A>> => {
  const best: Array<Match<A>> = []

  for (const entry of entries) {
    const rank = nameRank(entry.name, query)
    const last = best[sectionLimit - 1]

    if (rank === undefined || !offered(entry)) {
      continue
    }

    const match = { entry, rank }

    if (last !== undefined && !precedes(match, last)) {
      continue
    }

    const after = best.findIndex((other) => precedes(match, other))

    best.splice(after < 0 ? best.length : after, 0, match)

    best.length = Math.min(best.length, sectionLimit)
  }

  return best
}

const searched = (scope: MentionScope, catalog: MentionCatalog, query: string) => {
  const hidden = withheld(catalog, scope)

  return {
    threads: bestMatches(
      catalog.threads.values(),
      query,
      (entry) => isNamed(entry) && !hidden.ids.has(entry.thread.id),
    ),
    groups: bestMatches(
      catalog.groups.values(),
      query,
      (group) => offeredCount(hidden, group) > 0,
    ).map(({ entry, rank }) => ({
      rank,
      entry: { ...entry, count: offeredCount(hidden, entry) },
    })),
  }
}

const searches = new WeakMap<
  MentionCatalog,
  {
    readonly from: ThreadId | null
    readonly leaving: ReadonlyArray<ThreadId> | undefined
    readonly query: string
    readonly found: ReturnType<typeof searched>
  }
>()

export const foundMentions = (scope: MentionScope, query: string) => {
  const catalog = mentionCatalog(scope)
  const last = searches.get(catalog)

  if (last?.query === query && last.from === scope.from && last.leaving === scope.leaving) {
    return last.found
  }

  const found = searched(scope, catalog, query)

  searches.set(catalog, { from: scope.from, leaving: scope.leaving, query, found })

  return found
}

export const mentionedThread = (scope: MentionScope, id: ThreadId) => {
  const hidden = id === scope.from || scope.leaving?.includes(id) === true
  const entry = hidden ? undefined : mentionCatalog(scope).threads.get(id)

  return entry && isNamed(entry) ? entry.thread : undefined
}

export const mentionedGroup = (scope: MentionScope, id: string) => {
  const catalog = mentionCatalog(scope)
  const entry = catalog.groups.get(id)

  return entry !== undefined && offeredCount(withheld(catalog, scope), entry) > 0
    ? entry.group
    : undefined
}

export const groupIcon = (scope: MentionScope | undefined, id: string) =>
  scope && mentionCatalog(scope).groups.get(id)?.group.icon
