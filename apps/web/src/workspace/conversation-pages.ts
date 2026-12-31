import type { ProjectDecision } from '@harness/contracts/project-decisions'
import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import type { WorkDisplay } from '../settings/preferences.ts'
import { foldRuns, isExpanded, unfolded } from './run-folds.ts'
import type { ReadingLimit, RunBlock, RunFold, RunFoldChoices, RunFoldLimit } from './run-folds.ts'
import { isWorker } from './thread-summary.ts'
import { isMessage, turnsOf } from './turns.ts'
import { zenTranscript, zenWorkNotices } from './zen-timeline.ts'

type Notice = {
  readonly _tag: 'ZenNotice'
  readonly sequence: number
  readonly text: string
}

export type ConversationEntry = TimelineEntry | Notice | RunFold

export const visibleStep = (step: WorkStep) =>
  step._tag !== 'Tool' ||
  step.kind !== 'Question' ||
  (step.status !== 'Waiting' && step.status !== 'Completed')

type Page = {
  readonly key: string
  readonly turn: number | undefined
  readonly continued: boolean
  readonly rows: ReadonlyArray<ConversationEntry>
}

type Section = (choices: RunFoldChoices) => ReadonlyArray<Page>

const pageSize = 4

const noChoices: RunFoldChoices = {}

const noLimit: RunFoldLimit = { through: Number.POSITIVE_INFINITY }

export const standaloneTool = ({ open, steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => {
  const only = !open && steps.length === 1 ? steps[0] : undefined

  return only?._tag === 'Tool' && only.status === 'Completed' ? only : undefined
}

const mayHaveControls = (entry: ConversationEntry) =>
  entry._tag === 'Message' ||
  entry._tag === 'ThreadRequest' ||
  entry._tag === 'ThreadNotice' ||
  entry._tag === 'RunFold' ||
  (entry._tag === 'Answer' && entry.previews !== undefined) ||
  (entry._tag === 'Work' && standaloneTool(entry) === undefined)

export const showsDecisions = ({ _tag }: ConversationEntry) =>
  _tag === 'Message' || _tag === 'Answer' || _tag === 'RunContinued'

const allSteps = ({ steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => steps

const visibleSteps = ({ steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => {
  const visible = steps.filter(visibleStep)

  return visible.length > 0 ? visible : undefined
}

const rowSequences = Function.memoize(({ rows }: Page) => rows.map(({ sequence }) => sequence))

export const pageEntries = Function.memoize((items: ReadonlyArray<Page>) => items.map(rowSequences))

export type InlineDecisions = ReadonlyMap<number | undefined, ReadonlyArray<ProjectDecision>>

const noDecisions: InlineDecisions = new Map()

const withDecisionPages = (items: ReadonlyArray<Page>, controls: ReadonlyArray<number>) =>
  Function.memoize((decisions: InlineDecisions) => {
    const known = new Set(controls)

    const added = items.flatMap(({ rows }, index) =>
      !known.has(index) && rows.some((row) => showsDecisions(row) && decisions.has(row.sequence))
        ? [index]
        : [],
    )

    return added.length > 0 ? [...controls, ...added].sort((a, b) => a - b) : controls
  })

const groupPages = (items: ReadonlyArray<Page>) => {
  const candidates = items.flatMap(({ rows }, index) => (rows.some(mayHaveControls) ? [index] : []))
  const index = items.findLastIndex(({ rows }) => rows.some((row) => row._tag === 'RunStopped'))
  const last = items[index]?.rows.findLast((row) => row._tag === 'RunStopped')

  const active =
    index < 0 || candidates.includes(index)
      ? candidates
      : [...candidates, index].sort((a, b) => a - b)

  const settled = withDecisionPages(items, candidates)
  const retried = withDecisionPages(items, active)

  const candidatesFor = (stop: number | undefined, decisions = noDecisions) =>
    (stop !== undefined && last?.sequence === stop ? retried : settled)(decisions)

  return { items, keys: items.map(({ key }) => key), candidates, candidatesFor }
}

const paginate = (
  timeline: ThreadDetail['timeline'],
  mode: 'Coordinator' | 'Worker' | 'Zen',
  display: WorkDisplay,
  limit: ReadingLimit | undefined,
  question: Pick<ThreadDetail, 'pendingQuestion'> = {},
) => {
  const transcript = mode === 'Zen' ? zenTranscript(timeline) : timeline
  const { lead, turns } = turnsOf(transcript)
  const shownSteps = mode === 'Worker' ? allSteps : visibleSteps
  const runs = limit?.live === true && turns.length === 0 ? [lead] : turns
  const blocksOf = mode === 'Zen' ? unfolded : foldRuns(runs, shownSteps, limit)
  const latest = turns.pop()

  const pages = (
    entries: ThreadDetail['timeline'],
    turn: number | undefined,
    continued: boolean,
    fold?: RunFold,
  ) => {
    const result: Array<Page> = []
    let rows: Array<ConversationEntry> = []

    const startPage = (key: string) => {
      rows = []

      result.push({ key, turn, continued: continued || result.length > 0, rows })
    }

    const add = (entry: ConversationEntry) => {
      if (rows.length === 0 || rows.length === pageSize) {
        startPage(String(entry.sequence))
      }

      rows.push(entry)
    }

    const addEntry = (entry: TimelineEntry) => {
      if (entry._tag !== 'Work') {
        add(entry)
      } else if (mode === 'Zen') {
        for (const notice of zenWorkNotices(entry.steps, question)) {
          add({ _tag: 'ZenNotice', ...notice })
        }
      } else if (shownSteps(entry) !== undefined) {
        add(entry)
      }
    }

    if (fold !== undefined) {
      startPage(`fold-${fold.sequence}`)

      rows.push(fold)
    }

    entries.forEach(addEntry)

    return result
  }

  const sections = (blocks: ReadonlyArray<RunBlock>, turn?: number) => {
    const result: Array<Section> = []
    let plain: Array<TimelineEntry> = []
    let continued = false

    const closePlain = () => {
      const closed = pages(plain, turn, continued)

      plain = []

      continued ||= closed.length > 0

      result.push(() => closed)
    }

    for (const { fold, entries } of blocks) {
      if (fold === undefined) {
        plain.push(...entries)

        continue
      }

      closePlain()

      const follows = continued
      const collapsed: RunFold = { ...fold, expanded: false }
      const expanded: RunFold = { ...fold, expanded: true }

      const foldPages = Function.memoize((row: RunFold) =>
        pages(row.expanded ? entries : [], turn, follows, row),
      )

      result.push((choices) => foldPages(isExpanded(fold, display, choices) ? expanded : collapsed))

      continued = true
    }

    closePlain()

    return result
  }

  const first = transcript.find(isMessage)

  const history = [
    ...sections(blocksOf(lead)),
    ...turns.flatMap((turn) => sections(blocksOf(turn), turn[0]?.sequence)),
  ]

  const tail = latest === undefined ? [] : sections(blocksOf(latest))

  return (choices: RunFoldChoices) => ({
    first,
    history: groupPages(history.flatMap((section) => section(choices))),
    latest: groupPages(tail.flatMap((section) => section(choices))),
    start: latest?.[0],
  })
}

const cachedPages = (
  mode: Parameters<typeof paginate>[1],
  display: WorkDisplay,
  limit?: ReadingLimit,
) =>
  Function.memoize((timeline: ThreadDetail['timeline']) =>
    Function.memoize(paginate(timeline, mode, display, limit)),
  )

const cachedDisplay = (display: WorkDisplay, limit?: ReadingLimit) => ({
  coordinator: cachedPages('Coordinator', display, limit),
  worker: cachedPages('Worker', display, limit),
})

const displayPages = {
  Summary: cachedDisplay('Summary'),
  Recent: cachedDisplay('Recent'),
  Full: cachedDisplay('Full'),
}

const pausedPages = Function.memoize(({ through }: RunFoldLimit) => ({
  Summary: cachedDisplay('Summary', { through, live: false }),
  Recent: cachedDisplay('Recent', { through, live: false }),
  Full: cachedDisplay('Full', { through, live: false }),
}))

const settledPages = (limit: RunFoldLimit | null) =>
  limit === null ? displayPages : pausedPages(limit)

const livePages = Function.memoize(({ through }: RunFoldLimit) => ({
  Summary: cachedDisplay('Summary', { through, live: true }),
  Recent: cachedDisplay('Recent', { through, live: true }),
}))

const zenPages = cachedPages('Zen', 'Zen')

export const conversationPages = (
  thread: ThreadDetail,
  display: WorkDisplay,
  choices = noChoices,
  limit: RunFoldLimit | null = null,
) => {
  if (display === 'Zen') {
    return thread.pendingQuestion === undefined
      ? zenPages(thread.timeline)(noChoices)
      : paginate(thread.timeline, 'Zen', display, undefined, thread)(noChoices)
  }

  const live = thread.status === 'Running' || thread.status === 'Waiting'

  const pages =
    live && display !== 'Full' ? livePages(limit ?? noLimit)[display] : settledPages(limit)[display]

  const byTimeline = isWorker(thread) ? pages.worker : pages.coordinator

  return byTimeline(thread.timeline)(choices)
}
