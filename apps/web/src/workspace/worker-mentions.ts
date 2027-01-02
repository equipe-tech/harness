import { groupLook } from '@harness/contracts/coordination'
import { namedMentionLabel } from '@harness/contracts/mention'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadStatusLabel } from '#components/ThreadStatus'

import type { ChipLabel } from './chip-text.ts'
import type { DrawerContent, DrawerRow } from './components/ComposerDrawer.ts'
import { counted } from './count-label.ts'
import { fileChip, fileDrawer } from './file-mentions.ts'
import type { FileSearch } from './file-mentions.ts'
import { foundMentions, leadingRank, nameRank } from './mention-catalog.ts'
import type { MentionScope } from './mention-catalog.ts'
import { ChipTarget } from './message-draft.ts'
import { foldText } from './palette-ranking.ts'
import { groupMention, threadMention } from './reference-text.ts'
import { activityAge, threadLabel } from './thread-summary.ts'

export type NamedSources = {
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly sideChats?: ReadonlyArray<ThreadSummary>
  readonly scope: MentionScope | undefined
  readonly now: number | null
}

type Picked<M> = (chip: ChipLabel<ChipTarget>) => M

type Section<M> = {
  readonly label: string
  readonly rows: ReadonlyArray<DrawerRow<M>>
  readonly leads: boolean
}

export const workerChip = (
  worker: Pick<ThreadSummary, 'id' | 'title' | 'provider'>,
): ChipLabel<ChipTarget> => ({
  label: namedMentionLabel(worker.title),
  target: ChipTarget.Worker({ thread: worker.id, provider: worker.provider }),
})

const workerStatus = ({ status }: ThreadSummary) =>
  status === 'Waiting' ? 'waiting for the coordinator' : threadStatusLabel[status].toLowerCase()

const describedName = (label: string, description: string) => ({
  label,
  description,
  title: `${label} · ${description}`,
})

const foundRows = (rows: ReadonlyArray<ThreadSummary>, query: string) =>
  rows
    .flatMap((row) => {
      const rank = nameRank(foldText(row.title), query)

      return rank === undefined ? [] : [{ row, rank }]
    })
    .sort((left, right) => left.rank - right.rank)

const workerSection = <M>(
  workers: ReadonlyArray<ThreadSummary>,
  query: string,
  picked: Picked<M>,
): Section<M> => {
  const found = foundRows(workers, query)

  return {
    label: 'Agents',
    leads: (found[0]?.rank ?? Infinity) <= leadingRank,
    rows: found.map(({ row: worker }) => ({
      key: `worker:${worker.id}`,
      icon: { provider: worker.provider },
      ...describedName(worker.title, `Worker of this thread, ${workerStatus(worker)}`),
      picked: picked(workerChip(worker)),
    })),
  }
}

const sideChatSection = <M>(
  sideChats: ReadonlyArray<ThreadSummary>,
  now: number | null,
  query: string,
  picked: Picked<M>,
): Section<M> => {
  const found = foundRows(sideChats, query)

  return {
    label: 'Side chats',
    leads: (found[0]?.rank ?? Infinity) <= leadingRank,
    rows: found.map(({ row }) => ({
      key: `thread:${row.id}`,
      icon: 'thought',
      ...describedName(row.title, threadStatusLabel[row.status]),
      ...lastActive(row, now),
      picked: picked(threadMention(row)),
    })),
  }
}

const threadState = (thread: ThreadSummary) => {
  const { lifecycle } = thread

  return lifecycle === undefined || lifecycle.state === 'Active'
    ? threadLabel(thread)
    : lifecycle.state
}

const lastActive = ({ lastActivityAt }: ThreadSummary, now: number | null) =>
  lastActivityAt === null || now === null
    ? {}
    : { aside: `${activityAge(lastActivityAt, now)} ago` }

const threadSections = <M>(
  scope: MentionScope,
  now: number | null,
  query: string,
  picked: Picked<M>,
): ReadonlyArray<Section<M>> => {
  const { threads, groups } = foundMentions(scope, query)

  return [
    {
      label: 'Threads',
      leads: (threads[0]?.rank ?? Infinity) <= leadingRank,
      rows: threads.map(({ entry: { thread } }) => ({
        key: `thread:${thread.id}`,
        icon: 'thought',
        ...describedName(
          thread.title,
          [threadState(thread), thread.group?.name].filter(Boolean).join(' · '),
        ),
        ...lastActive(thread, now),
        picked: picked(threadMention(thread)),
      })),
    },
    {
      label: 'Groups',
      leads: (groups[0]?.rank ?? Infinity) <= leadingRank,
      rows: groups.map(({ entry: { group, count } }) => ({
        key: `group:${group.id}`,
        icon: { look: groupLook(group) },
        ...describedName(group.name, counted(count, 'thread')),
        picked: picked(groupMention(group)),
      })),
    },
  ]
}

const unmatched = ({ workers, scope }: NamedSources) => {
  if (scope === undefined) {
    return workers.length > 0 ? 'No matching file or agent' : 'No matching file'
  }

  return `No matching file, ${workers.length > 0 ? 'agent, ' : ''}thread or group`
}

const namesFile = (files: FileSearch, query: string) =>
  AsyncResult.isSuccess(files) && !files.waiting && foldText(files.value[0] ?? '').includes(query)

const bareChoice = (rows: number, workers: number, searching: boolean) => {
  if (rows > 0 || workers > 0) {
    return {}
  }

  return { unchosen: searching ? ('Wait' as const) : ('Send' as const) }
}

const unchosen = <M>(
  query: string,
  content: DrawerContent<M>,
  leading: ReadonlyArray<Section<M>>,
  workers: ReadonlyArray<ThreadSummary>,
) => {
  const searching = content.searching === true

  if (query === '') {
    return bareChoice(content.groups[0]?.rows.length ?? 0, workers.length, searching)
  }

  return searching && leading.length === 0 ? { unchosen: 'Wait' as const } : {}
}

export const mentionDrawer = <M>(
  files: FileSearch,
  sources: NamedSources,
  query: string,
  picked: Picked<M>,
): DrawerContent<M> => {
  const { workers, sideChats = [], scope, now } = sources
  const folded = foldText(query)
  const content = fileDrawer(query, files, (path) => picked(fileChip(path)))

  const sections = [
    workerSection(workers, folded, picked),
    sideChatSection(sideChats, now, folded, picked),
    ...(scope === undefined ? [] : threadSections(scope, now, folded, picked)),
  ].filter(({ rows }) => rows.length > 0)

  const filesFirst = content.searching === true || namesFile(files, folded)
  const leading = sections.filter(({ leads }) => !filesFirst || (leads && query !== ''))
  const following = sections.filter((section) => !leading.includes(section))

  const showStatus =
    content.searching === true || AsyncResult.isFailure(files) || content.groups.length === 0

  return {
    groups: [...leading, ...content.groups, ...following],
    empty: showStatus ? content.empty : unmatched(sources),
    ...(showStatus && { status: content.empty }),
    ...(content.searching && { searching: true }),
    ...unchosen(query, content, leading, sources.workers),
  }
}
