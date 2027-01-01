import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { WorkDisplay } from '../settings/preferences.ts'
import { isWakeTurn, replacedReplies, replyHeadline, replyText } from './reply-sections.ts'
import {
  isAssistantMessage,
  isFinalAnswer,
  isFinalReply,
  isReport,
  isUserMessage,
  startsTurn,
} from './turns.ts'
import { callTotal, stoppedCounts, toolStatus, workDuration } from './work-summary.ts'

type Timeline = ReadonlyArray<TimelineEntry>

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

export type RunFold = {
  readonly _tag: 'RunFold'
  readonly sequence: number
  readonly through: number
  readonly expanded: boolean
  readonly title: string
  readonly detail: string | undefined
  readonly replacedBy?: number
}

export const RunFoldChoice = Schema.Struct({ display: WorkDisplay, expanded: Schema.Boolean })

export type RunFoldChoice = typeof RunFoldChoice.Type

export const RunFoldChoices = Schema.Record(Schema.String, RunFoldChoice)

export type RunFoldChoices = typeof RunFoldChoices.Type

export const RunFoldLimit = Schema.Struct({ through: Schema.Number })

export type RunFoldLimit = typeof RunFoldLimit.Type

export type ReadingLimit = RunFoldLimit & { readonly live: boolean }

export type RunBlock = {
  readonly fold: Omit<RunFold, 'expanded'> | undefined
  readonly entries: Timeline
}

type ShownSteps = (work: Work) => ReadonlyArray<WorkStep> | undefined

type FoldView = { readonly shownSteps: ShownSteps; readonly live: boolean }

const choiceWithin = (
  { sequence, through }: Pick<RunFold, 'sequence' | 'through'>,
  choices: RunFoldChoices,
) => {
  const earlier = Object.keys(choices).find(
    (key) => sequence < Number(key) && Number(key) <= through,
  )

  return choices[sequence] ?? (earlier === undefined ? undefined : choices[earlier])
}

export const isExpanded = (
  fold: Pick<RunFold, 'sequence' | 'through'>,
  display: WorkDisplay,
  choices: RunFoldChoices,
) => {
  const choice = choiceWithin(fold, choices)

  return choice?.display === display ? choice.expanded : display === 'Full'
}

const isUpdate = (entry: TimelineEntry) => isAssistantMessage(entry) && !isReport(entry)

const isIntermediate = (entry: TimelineEntry) =>
  entry._tag === 'Work' ||
  entry._tag === 'BackgroundFinished' ||
  (isUpdate(entry) && !isFinalAnswer(entry))

const joinsEarlierTurn = ([start]: Timeline) =>
  (start?._tag === 'Message' || start?._tag === 'RunContinued') && start.joined === true

const isStop = ({ _tag }: TimelineEntry) => _tag === 'RunStopped'

const runningTurn = (turns: ReadonlyArray<Timeline>) => {
  const latest = turns.at(-1)

  return latest?.some((entry) => isFinalAnswer(entry) || isStop(entry)) ? undefined : latest
}

const settledTurns = (turns: ReadonlyArray<Timeline>, running: Timeline | undefined) => {
  const settled = new Set<Timeline>()
  let carried = false

  for (const turn of turns.toReversed()) {
    const done: boolean = turn.some(isFinalAnswer) || (carried && !turn.some(isStop))

    if (done) {
      settled.add(turn)
    }

    carried = (done || turn === running) && joinsEarlierTurn(turn)
  }

  return settled
}

const knownTime = (entry: TimelineEntry, edge: 'startedAt' | 'finishedAt') => {
  if (entry._tag === 'Work') {
    return entry[edge]
  }

  return entry._tag === 'Message' ? entry.sentAt : null
}

const startTime = (before: TimelineEntry | undefined, first: TimelineEntry) => {
  if (before !== undefined && isUserMessage(before) && before.sentAt !== null) {
    return before.sentAt
  }

  if ((before?._tag === 'RunContinued' || before?._tag === 'Answer') && before.at !== undefined) {
    return before.at
  }

  return knownTime(first, 'startedAt')
}

const endTime = (segment: Timeline, after: TimelineEntry | undefined) => {
  if (after !== undefined && isFinalReply(after) && after.sentAt !== null) {
    return after.sentAt
  }

  if (after?._tag === 'Answer') {
    const asked = segment
      .flatMap((entry) => (entry._tag === 'Work' ? entry.steps : []))
      .findLast((step) => step._tag === 'Tool' && step.kind === 'Question')

    if (asked?._tag === 'Tool') {
      return asked.startedAt
    }
  }

  return (
    segment.map((entry) => knownTime(entry, 'finishedAt')).findLast((time) => time !== null) ?? null
  )
}

const foldDetail = (segment: Timeline, { shownSteps, live }: FoldView) => {
  const calls = segment
    .flatMap((entry) => (entry._tag === 'Work' ? (shownSteps(entry) ?? []) : []))
    .filter((step) => step._tag === 'Tool')

  const failedCommands = segment.flatMap((entry) =>
    entry._tag === 'BackgroundFinished' && entry.status === 'error' ? ['Failed' as const] : [],
  )

  const parts = [
    ...(calls.length > 0 ? [callTotal(calls.length)] : []),
    ...stoppedCounts([...calls.map((call) => toolStatus(call, live)), ...failedCommands]),
  ]

  return parts.length > 0 ? parts.join(' · ') : undefined
}

const segmentFold = (
  turn: Timeline,
  from: number,
  to: number,
  view: FoldView,
): RunBlock['fold'] => {
  const segment = turn.slice(from, to)
  const [first] = segment

  const visible = segment.filter(
    (entry) => entry._tag !== 'Work' || view.shownSteps(entry) !== undefined,
  )

  if (first === undefined || (visible.length < 2 && !segment.some(isAssistantMessage))) {
    return undefined
  }

  const duration = workDuration({
    startedAt: startTime(turn[from - 1], first),
    finishedAt: endTime(segment, turn[to]),
  })

  return {
    _tag: 'RunFold',
    sequence: first.sequence,
    through: segment.at(-1)?.sequence ?? first.sequence,
    title: duration === undefined ? 'Worked' : `Worked for ${duration}`,
    detail: foldDetail(segment, view),
  }
}

const turnBlocks = (turn: Timeline, view: FoldView) => {
  const answered = turn.findLastIndex(isFinalReply)
  const limit = answered < 0 ? turn.length : answered
  const blocks: Array<RunBlock> = []
  let from = 0

  const close = (to: number) => {
    if (from < to) {
      blocks.push({ fold: segmentFold(turn, from, to, view), entries: turn.slice(from, to) })
    }
  }

  for (const [index, entry] of turn.entries()) {
    if (index < limit && isIntermediate(entry)) {
      continue
    }

    close(index)

    blocks.push({ fold: undefined, entries: [entry] })

    from = index + 1
  }

  close(turn.length)

  return blocks
}

export const unfolded = (entries: Timeline): ReadonlyArray<RunBlock> => [
  { fold: undefined, entries },
]

const staysVisible = (entry: TimelineEntry, index: number, turn: Timeline) =>
  !isIntermediate(entry) && !isFinalReply(entry) && !(index === 0 && isWakeTurn(turn))

const replyBlocks = (
  turn: Timeline,
  replacedBy: number,
  view: FoldView,
): ReadonlyArray<RunBlock> => {
  const from = turn.findLastIndex((entry, index) => staysVisible(entry, index, turn)) + 1
  const folded = turn.slice(from)
  const [first] = folded

  if (first === undefined || !folded.some(isFinalAnswer)) {
    return turnBlocks(turn, view)
  }

  const fold = {
    _tag: 'RunFold',
    sequence: first.sequence,
    through: folded.at(-1)?.sequence ?? first.sequence,
    title: replyHeadline(replyText(folded)) || 'Earlier reply',
    detail: foldDetail(folded, view),
    replacedBy,
  } as const

  return [...turnBlocks(turn.slice(0, from), view), { fold, entries: folded }]
}

const latestUpdate = (turn: Timeline) => {
  const last = turn.findLastIndex(isUpdate)

  return turn.slice(0, last + 1).findLastIndex((entry) => !isUpdate(entry)) + 1
}

const limitedBlocks = (
  turn: Timeline,
  end: number,
  { through }: RunFoldLimit,
  view: FoldView,
): ReadonlyArray<RunBlock> => {
  const within = turn.slice(0, end).filter(({ sequence }) => sequence <= through)

  return [...turnBlocks(within, view), ...unfolded(turn.slice(within.length))]
}

const liveBlocks = (turn: Timeline, limit: RunFoldLimit, shownSteps: ShownSteps) => {
  const blocks = limitedBlocks(turn, latestUpdate(turn), limit, { shownSteps, live: true })
  const last = blocks.slice(0, -1).findLast(({ entries }) => !entries.every(isReport))

  return blocks.map((block) =>
    block === last && block.fold ? { ...block, fold: { ...block.fold, title: 'Working' } } : block,
  )
}

export const foldRuns = (
  turns: ReadonlyArray<Timeline>,
  shownSteps: ShownSteps,
  reading: ReadingLimit | undefined,
) => {
  const limit = reading?.live === true ? reading : undefined
  const running = limit && runningTurn(turns)
  const finished = settledTurns(turns, undefined)
  const settled = settledTurns(turns, running)
  const replaced = replacedReplies(turns, reading?.through ?? Number.POSITIVE_INFINITY)

  return (turn: Timeline) => {
    if (limit !== undefined && turn === running) {
      return liveBlocks(turn, limit, shownSteps)
    }

    if (!settled.has(turn)) {
      return unfolded(turn)
    }

    const view = { shownSteps, live: false }
    const replacedBy = replaced.get(turn)

    if (replacedBy !== undefined) {
      return replyBlocks(turn, replacedBy, view)
    }

    return limit === undefined || finished.has(turn)
      ? turnBlocks(turn, view)
      : limitedBlocks(turn, turn.length, limit, view)
  }
}

export const withoutCutRun = (timeline: Timeline) => {
  const turn = timeline.findIndex(startsTurn)
  const cut = turn < 0 ? timeline : timeline.slice(0, turn)
  const answer = cut.findLastIndex(isFinalAnswer)

  return timeline.slice(Math.max(0, answer < 0 ? turn : answer))
}
