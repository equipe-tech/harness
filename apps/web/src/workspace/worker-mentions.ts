import { namedMentionLabel } from '@harness/contracts/mention'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadStatusLabel } from '#components/ThreadStatus'

import type { ChipLabel } from './chip-text.ts'
import type { DrawerContent, DrawerRow } from './components/ComposerDrawer.ts'
import { isSpaced } from './composer-trigger.ts'
import { counted } from './count-label.ts'
import { fileChip, fileDrawer } from './file-mentions.ts'
import type { FileSearch } from './file-mentions.ts'
import { foldedName, foundMentions, leadingRank, nameRank } from './mention-catalog.ts'
import type { MentionScope } from './mention-catalog.ts'
import { ChipTarget } from './message-draft.ts'
import { groupMention, threadMention } from './reference-text.ts'
import { activityAge } from './thread-summary.ts'

export type NamedSources = {
  readonly workers: ReadonlyArray<ThreadSummary>
  readonly scope: MentionScope | undefined
  readonly now: number | null
}

type Picked<M> = (chip: ChipLabel<ChipTarget>) => M

type Section<M> = {
  readonly label: string
  readonly rows: ReadonlyArray<DrawerRow<M>>
  readonly leads: boolean
}

const workerChip = (worker: ThreadSummary): ChipLabel<ChipTarget> => ({
  label: namedMentionLabel(worker.title),
  target: ChipTarget.Worker({ thread: worker.id, provider: worker.provider }),
})

const workerStatus = ({ status }: ThreadSummary) =>
  status === 'Waiting' ? 'waiting for the coordinator' : threadStatusLabel[status].toLowerCase()

const foundWorkers = (workers: ReadonlyArray<ThreadSummary>, query: string) =>
  workers
    .flatMap((worker) => {
      const rank = nameRank(foldedName(worker.title), query)

      return rank === undefined ? [] : [{ worker, rank }]
    })
    .sort((left, right) => left.rank - right.rank)

export const namesMention = (
  { workers, scope }: Pick<NamedSources, 'workers' | 'scope'>,
  query: string,
) => {
  const folded = foldedName(query)

  if (foundWorkers(workers, folded).length > 0) {
    return true
  }

  const found = scope && foundMentions(scope, folded)

  return found !== undefined && found.threads.length + found.groups.length > 0
}

const workerSection = <M>(
  workers: ReadonlyArray<ThreadSummary>,
  query: string,
  picked: Picked<M>,
): Section<M> => {
  const found = foundWorkers(workers, query)

  return {
    label: 'Agents',
    leads: (found[0]?.rank ?? Infinity) <= leadingRank,
    rows: found.map(({ worker }) => ({
      key: `worker:${worker.id}`,
      icon: { provider: worker.provider },
      label: worker.title,
      description: `Worker of this thread, ${workerStatus(worker)}`,
      picked: picked(workerChip(worker)),
    })),
  }
}

const threadState = ({ status, lifecycle }: ThreadSummary) =>
  lifecycle === undefined || lifecycle.state === 'Active'
    ? threadStatusLabel[status]
    : lifecycle.state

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
        label: thread.title,
        description: [threadState(thread), thread.group?.name].filter(Boolean).join(' · '),
        ...lastActive(thread, now),
        picked: picked(threadMention(thread)),
      })),
    },
    {
      label: 'Groups',
      leads: (groups[0]?.rank ?? Infinity) <= leadingRank,
      rows: groups.map(({ entry: { group, count } }) => ({
        key: `group:${group.id}`,
        icon: group.icon ?? 'folder',
        label: group.name,
        description: counted(count, 'thread'),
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
  AsyncResult.isSuccess(files) && !files.waiting && foldedName(files.value[0] ?? '').includes(query)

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

const namedDrawer = <M>(sections: ReadonlyArray<Section<M>>): DrawerContent<M> | undefined =>
  sections.length === 0 ? undefined : { groups: sections, empty: '', unchosen: 'Wait' }

const fileFirstDrawer = <M>(
  files: FileSearch,
  sources: NamedSources,
  query: string,
  sections: ReadonlyArray<Section<M>>,
  picked: Picked<M>,
): DrawerContent<M> => {
  const folded = foldedName(query)
  const content = fileDrawer(query, files, (path) => picked(fileChip(path)))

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

export const mentionDrawer = <M>(
  files: FileSearch,
  sources: NamedSources,
  query: string,
  picked: Picked<M>,
): DrawerContent<M> | undefined => {
  const { workers, scope, now } = sources
  const folded = foldedName(query)

  const sections = [
    workerSection(workers, folded, picked),
    ...(scope === undefined ? [] : threadSections(scope, now, folded, picked)),
  ].filter(({ rows }) => rows.length > 0)

  return isSpaced(query)
    ? namedDrawer(sections)
    : fileFirstDrawer(files, sources, query, sections, picked)
}
