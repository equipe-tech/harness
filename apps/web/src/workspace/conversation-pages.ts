import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import type { WorkDisplay } from '../settings/preferences.ts'
import { isMessage, turnsOf } from './turns.ts'
import { zenTranscript, zenWorkNotices } from './zen-timeline.ts'

type Notice = {
  readonly _tag: 'ZenNotice'
  readonly sequence: number
  readonly text: string
}

export type ConversationEntry = TimelineEntry | Notice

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

export const standaloneTool = ({ open, steps }: Extract<TimelineEntry, { _tag: 'Work' }>) => {
  const only = !open && steps.length === 1 ? steps[0] : undefined

  return only?._tag === 'Tool' && only.status === 'Completed' ? only : undefined
}

const mayHaveControls = (entry: ConversationEntry) =>
  entry._tag === 'Message' || (entry._tag === 'Work' && standaloneTool(entry) === undefined)

const groupPages = (items: ReadonlyArray<Page>) => {
  const candidates = items.flatMap(({ rows }, index) => (rows.some(mayHaveControls) ? [index] : []))
  const index = items.findLastIndex(({ rows }) => rows.some((row) => row._tag === 'RunStopped'))
  const last = items[index]?.rows.findLast((row) => row._tag === 'RunStopped')

  const active =
    index < 0 || candidates.includes(index)
      ? candidates
      : [...candidates, index].sort((a, b) => a - b)

  const withRetry = (stop: number) => (last?.sequence === stop ? active : candidates)

  const entryPages: Record<string, number> = {}

  for (const [page, { rows }] of items.entries()) {
    for (const entry of rows) {
      if (entry._tag === 'Message' || entry._tag === 'Work') {
        entryPages[entry.sequence] = page
      }
    }
  }

  return { items, keys: items.map(({ key }) => key), entryPages, candidates, withRetry }
}

const paginate = (
  timeline: ThreadDetail['timeline'],
  mode: 'Coordinator' | 'Worker' | 'Zen',
  question: Pick<ThreadDetail, 'pendingQuestion'> = {},
) => {
  const transcript = mode === 'Zen' ? zenTranscript(timeline) : timeline
  const { lead, turns } = turnsOf(transcript)
  const latest = turns.pop()

  const pages = (entries: ThreadDetail['timeline'], turn?: number) => {
    const result: Array<Page> = []
    let rows: Array<ConversationEntry> = []

    const add = (entry: ConversationEntry) => {
      if (rows.length === 0 || rows.length === pageSize) {
        rows = []

        result.push({ key: String(entry.sequence), turn, continued: result.length > 0, rows })
      }

      rows.push(entry)
    }

    for (const entry of entries) {
      if (entry._tag !== 'Work') {
        add(entry)
      } else if (mode === 'Zen') {
        for (const notice of zenWorkNotices(entry.steps, question)) {
          add({ _tag: 'ZenNotice', ...notice })
        }
      } else if (mode === 'Worker' || entry.steps.some(visibleStep)) {
        add(entry)
      }
    }

    return result
  }

  return {
    first: transcript.find(isMessage),
    history: groupPages([
      ...pages(lead),
      ...turns.flatMap((turn) => pages(turn, turn[0]?.sequence)),
    ]),
    latest: groupPages(latest === undefined ? [] : pages(latest)),
    sequence: latest?.[0]?.sequence,
  }
}

const cachedPages = (mode: Parameters<typeof paginate>[1]) =>
  Function.memoize((timeline: ThreadDetail['timeline']) => paginate(timeline, mode))

const coordinatorPages = cachedPages('Coordinator')
const workerPages = cachedPages('Worker')
const zenPages = cachedPages('Zen')

export const conversationPages = (thread: ThreadDetail, display: WorkDisplay) => {
  if (display === 'Zen') {
    return thread.pendingQuestion === undefined
      ? zenPages(thread.timeline)
      : paginate(thread.timeline, 'Zen', thread)
  }

  return thread.coordinator === undefined
    ? coordinatorPages(thread.timeline)
    : workerPages(thread.timeline)
}
