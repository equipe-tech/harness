import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import type { WorkDisplay } from '../settings/preferences.ts'
import { foldSettledRuns, unfolded } from './run-folds.ts'
import type { RunBlock, RunFold, RunFoldChoices } from './run-folds.ts'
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

const pageSize = 4

const noChoices: RunFoldChoices = {}

export const standaloneTool = ({ open, steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => {
  const only = !open && steps.length === 1 ? steps[0] : undefined

  return only?._tag === 'Tool' && only.status === 'Completed' ? only : undefined
}

const mayHaveControls = (entry: ConversationEntry) =>
  entry._tag === 'Message' ||
  entry._tag === 'RunFold' ||
  (entry._tag === 'Work' && standaloneTool(entry) === undefined)

const allSteps = ({ steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => steps

const visibleSteps = ({ steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => {
  const visible = steps.filter(visibleStep)

  return visible.length > 0 ? visible : undefined
}

const groupPages = (items: ReadonlyArray<Page>) => {
  const candidates = items.flatMap(({ rows }, index) => (rows.some(mayHaveControls) ? [index] : []))
  const index = items.findLastIndex(({ rows }) => rows.some((row) => row._tag === 'RunStopped'))
  const last = items[index]?.rows.findLast((row) => row._tag === 'RunStopped')

  const active =
    index < 0 || candidates.includes(index)
      ? candidates
      : [...candidates, index].sort((a, b) => a - b)

  const withRetry = (stop: number) => (last?.sequence === stop ? active : candidates)

  return { items, keys: items.map(({ key }) => key), candidates, withRetry }
}

const paginate = (
  timeline: ThreadDetail['timeline'],
  mode: 'Coordinator' | 'Worker' | 'Zen',
  display: WorkDisplay,
  choices: RunFoldChoices,
  question: Pick<ThreadDetail, 'pendingQuestion'> = {},
) => {
  const transcript = mode === 'Zen' ? zenTranscript(timeline) : timeline
  const { lead, turns } = turnsOf(transcript)
  const shownSteps = mode === 'Worker' ? allSteps : visibleSteps

  const blocksOf =
    mode === 'Zen' ? unfolded : foldSettledRuns(turns, { display, choices, shownSteps })

  const latest = turns.pop()

  const pages = (blocks: ReadonlyArray<RunBlock>, turn?: number) => {
    const result: Array<Page> = []
    let rows: Array<ConversationEntry> = []

    const startPage = (key: string) => {
      rows = []

      result.push({ key, turn, continued: result.length > 0, rows })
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

    for (const { fold, entries } of blocks) {
      if (fold === undefined) {
        entries.forEach(addEntry)

        continue
      }

      startPage(`fold-${fold.sequence}`)

      rows.push(fold)

      if (fold.expanded) {
        entries.forEach(addEntry)
      }

      rows = []
    }

    return result
  }

  return {
    first: transcript.find(isMessage),
    history: groupPages([
      ...pages(unfolded(lead)),
      ...turns.flatMap((turn) => pages(blocksOf(turn), turn[0]?.sequence)),
    ]),
    latest: groupPages(latest === undefined ? [] : pages(blocksOf(latest))),
    sequence: latest?.[0]?.sequence,
  }
}

const cachedPages = (mode: Parameters<typeof paginate>[1], display: WorkDisplay) =>
  Function.memoize((timeline: ThreadDetail['timeline']) =>
    Function.memoize((choices: RunFoldChoices) => paginate(timeline, mode, display, choices)),
  )

const cachedDisplay = (display: WorkDisplay) => ({
  coordinator: cachedPages('Coordinator', display),
  worker: cachedPages('Worker', display),
})

const displayPages = {
  Summary: cachedDisplay('Summary'),
  Recent: cachedDisplay('Recent'),
  Full: cachedDisplay('Full'),
}

const zenPages = cachedPages('Zen', 'Zen')

export const conversationPages = (
  thread: ThreadDetail,
  display: WorkDisplay,
  choices = noChoices,
) => {
  if (display === 'Zen') {
    return thread.pendingQuestion === undefined
      ? zenPages(thread.timeline)(noChoices)
      : paginate(thread.timeline, 'Zen', display, noChoices, thread)
  }

  const pages = displayPages[display]
  const byTimeline = thread.coordinator === undefined ? pages.coordinator : pages.worker

  return byTimeline(thread.timeline)(choices)
}
