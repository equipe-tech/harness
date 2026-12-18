import type {
  HistoryEntry,
  ModelContext,
  ModelMessage,
  PendingInput,
} from '@harness/agent-loop/thread-projections'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import type { ReferenceHelpers } from './model-context-implementation.ts'
import {
  bump,
  countMessages,
  imageKinds,
  noteKinds,
  tally,
} from './model-context-message-census.ts'

type CoveredEvaluation = {
  readonly planned: ReadonlyArray<ThreadEvent>
  readonly compacted: ReadonlyArray<ThreadEvent> | undefined
  readonly context: ModelContext
  readonly messages: ReadonlyArray<ModelMessage>
  readonly decided: { readonly Trigger: boolean; readonly Overflow: boolean }
}

type CoveredPoint = {
  readonly planned: ReadonlyArray<ThreadEvent>
  readonly context: ModelContext
  readonly pending: ReadonlyArray<PendingInput>
  readonly active: boolean
  readonly account: boolean
  readonly required: boolean
  readonly withheld: { readonly input: number; readonly cell: number }
}

type HeldKind = 'userMessages' | 'workers' | 'cells' | 'questions' | 'other'

type Crossings = {
  readonly queued: boolean
  readonly compaction: boolean
  readonly responses: ReadonlySet<string>
}

type PointState = {
  readonly workers: ReadonlySet<string>
  readonly cells: ReadonlySet<string>
  readonly answered: ReadonlySet<string>
  readonly notice: boolean
  readonly crossings: Map<string, Crossings>
}

const queuedAcross = (events: ReadonlyArray<ThreadEvent>, boundary: number, strict: boolean) => {
  const queued = new Map<string, number>()

  return events.some((event) => {
    if (event._tag === 'InputQueued') {
      queued.set(event.inputId, event.sequence)
    }

    return (
      event._tag === 'InputAccepted' &&
      (strict ? event.sequence > boundary : event.sequence >= boundary) &&
      (queued.get(event.inputId) ?? boundary) < boundary
    )
  })
}

const isResponseItem = (event: ThreadEvent) =>
  event._tag === 'ItemCompleted' &&
  event.item._tag !== 'UserMessage' &&
  event.item._tag !== 'ToolResult'

const responsesAcrossCut = (events: ReadonlyArray<ThreadEvent>, firstKept: number) => {
  const firsts = new Map<string, number>()
  const across = new Set<string>()

  for (const event of events) {
    if (event._tag !== 'ItemCompleted' || !isResponseItem(event)) {
      continue
    }

    const first = firsts.get(event.responseId) ?? event.sequence

    firsts.set(event.responseId, first)

    if (first < firstKept && event.sequence >= firstKept) {
      across.add(event.responseId)
    }
  }

  return across
}

const cutCrossings = (
  events: ReadonlyArray<ThreadEvent>,
  { firstKept, sequence }: { readonly firstKept: number; readonly sequence: number },
): Crossings => ({
  queued: queuedAcross(events, firstKept, false),
  compaction: queuedAcross(events, sequence, true),
  responses: responsesAcrossCut(events, firstKept),
})

const cutCounts = () => ({
  withCut: 0,
  held: tally(['userMessages', 'workers', 'cells', 'questions', 'other']),
  heldAcrossCut: 0,
  queuedAcrossCut: 0,
  queuedAcrossCompaction: 0,
  responseAcrossCut: 0,
})

type CutCounts = ReturnType<typeof cutCounts>

const latestCut = (events: ReadonlyArray<ThreadEvent>) =>
  events.findLast(
    (event): event is Extract<ThreadEvent, { _tag: 'HistoryCompacted' }> =>
      event._tag === 'HistoryCompacted',
  )

const finishedCalls = (helpers: ReferenceHelpers, planned: ReadonlyArray<ThreadEvent>) => {
  const finished = new Map<string, number>()

  for (const event of planned) {
    if (event._tag === 'ToolCallFinished' && event.nested === undefined) {
      finished.set(helpers.callKey(event.runId, event.toolCallId), event.sequence)
    }
  }

  return finished
}

const workerCalls = (helpers: ReferenceHelpers, planned: ReadonlyArray<ThreadEvent>) => {
  const workers = new Set<string>()
  const runId = helpers.projectThreadRun(planned).runId

  if (runId === undefined) {
    return { workers, notice: false }
  }

  const finished = finishedCalls(helpers, planned)
  const since = helpers.latestResponseSequence(planned, runId)
  const { open, closed } = helpers.projectRunTasks(planned, runId)
  let notice = false

  for (const { calls } of open) {
    const call = calls.at(-1)

    if (call) {
      workers.add(helpers.callKey(runId, call.toolCallId))
    }
  }

  for (const call of [...open, ...closed].flatMap(({ calls }) => calls.slice(-1))) {
    const key = helpers.callKey(call.runId, call.toolCallId)

    if ((finished.get(key) ?? since) > since) {
      workers.add(key)

      notice ||= call.sequence < since
    }
  }

  return { workers, notice }
}

export const makeCoverage = (helpers: ReferenceHelpers) => {
  const states = new WeakMap<ReadonlyArray<ThreadEvent>, PointState>()

  const counts = {
    evaluations: 0,
    storedCut: cutCounts(),
    plannedCut: cutCounts(),
    compactions: tally(['Trigger', 'Overflow']),
    notes: tally(noteKinds),
    images: tally(imageKinds),
    points: tally([
      'evaluated',
      'activeRun',
      'pendingInput',
      'pendingInterrupt',
      'pendingContinuation',
      'returnNotice',
      'heldWorkerCalls',
      'uncollectedCells',
      'runAccount',
      'requiredAccount',
      'withheldInput',
      'withheldCell',
    ]),
  }

  const pointState = (planned: ReadonlyArray<ThreadEvent>) => {
    const cached = states.get(planned)

    if (cached) {
      return cached
    }

    const { workers, notice } = workerCalls(helpers, planned)

    const state: PointState = {
      workers,
      cells: new Set(
        Array.from(helpers.cellInventory(planned).uncollected.values(), ({ owner }) => owner),
      ),
      answered: new Set(
        planned.flatMap((event) =>
          event._tag === 'QuestionAnswered' ? [helpers.callKey(event.runId, event.toolCallId)] : [],
        ),
      ),
      notice,
      crossings: new Map(),
    }

    states.set(planned, state)

    return state
  }

  const heldKinds = (entry: HistoryEntry, state: PointState, compacting: RunId) => {
    if (entry._tag === 'Message') {
      return entry.message._tag === 'UserMessage' && entry.runId === compacting
        ? ['userMessages' as const]
        : ['other' as const]
    }

    const keys = entry.response.items.flatMap((item) =>
      item._tag === 'ToolCall' ? [helpers.callKey(entry.runId, item.toolCallId)] : [],
    )

    const kinds: Array<HeldKind> = [
      ...(keys.some((key) => state.workers.has(key)) ? ['workers' as const] : []),
      ...(keys.some((key) => state.cells.has(key)) ? ['cells' as const] : []),
      ...(entry.runId === compacting && keys.some((key) => state.answered.has(key))
        ? ['questions' as const]
        : []),
    ]

    return kinds.length > 0 ? kinds : ['other' as const]
  }

  const countHeld = (
    into: CutCounts,
    held: ReadonlyArray<HistoryEntry>,
    state: PointState,
    { compacting, crossings }: { readonly compacting: RunId; readonly crossings: Crossings },
  ) => {
    for (const entry of held) {
      for (const kind of heldKinds(entry, state, compacting)) {
        bump(into.held, kind)
      }

      if (entry._tag === 'Response' && crossings.responses.has(entry.response.responseId)) {
        into.heldAcrossCut += 1
      }
    }
  }

  const recordCut = (
    into: CutCounts,
    events: ReadonlyArray<ThreadEvent>,
    context: ModelContext,
    state: PointState,
  ) => {
    const cut = latestCut(events)

    if (cut === undefined) {
      return
    }

    const { firstKept, runId, sequence } = cut
    const key = `${firstKept}:${sequence}`
    const crossings = state.crossings.get(key) ?? cutCrossings(events, { firstKept, sequence })

    state.crossings.set(key, crossings)

    into.withCut += 1

    countHeld(into, context.held, state, { compacting: runId, crossings })

    into.queuedAcrossCut += crossings.queued ? 1 : 0
    into.queuedAcrossCompaction += crossings.compaction ? 1 : 0
    into.responseAcrossCut += crossings.responses.size > 0 ? 1 : 0
  }

  const record = (evaluation: CoveredEvaluation) => {
    const state = pointState(evaluation.planned)

    counts.evaluations += 1

    countMessages(evaluation.messages, counts.notes, counts.images)

    bump(counts.compactions, 'Trigger', evaluation.decided.Trigger ? 1 : 0)

    bump(counts.compactions, 'Overflow', evaluation.decided.Overflow ? 1 : 0)

    if (evaluation.compacted) {
      recordCut(counts.plannedCut, evaluation.compacted, evaluation.context, state)
    }
  }

  const recordPoint = (point: CoveredPoint) => {
    const state = pointState(point.planned)

    recordCut(counts.storedCut, point.planned, point.context, state)

    const flags = {
      evaluated: true,
      activeRun: point.active,
      pendingInput: point.pending.length > 0,
      pendingInterrupt: point.pending.some(({ delivery }) => delivery === 'Interrupt'),
      pendingContinuation: point.pending.some(({ continuation }) => continuation === true),
      returnNotice: state.notice,
      heldWorkerCalls: state.workers.size > 0,
      uncollectedCells: state.cells.size > 0,
      runAccount: point.account,
      requiredAccount: point.required,
      withheldInput: point.withheld.input > 0,
      withheldCell: point.withheld.cell > 0,
    }

    for (const [name, set] of Object.entries(flags)) {
      bump(counts.points, name, set ? 1 : 0)
    }
  }

  return {
    record,
    recordPoint,
    summary: () => counts,
  }
}

export type Coverage = ReturnType<typeof makeCoverage>

const addCounts = (value: unknown, path: string, into: Map<string, number>) => {
  if (typeof value === 'number') {
    into.set(path, (into.get(path) ?? 0) + value)

    return
  }

  if (typeof value === 'object' && value !== null) {
    for (const [name, entry] of Object.entries(value)) {
      addCounts(entry, path ? `${path}.${name}` : name, into)
    }
  }
}

export const mergeCoverage = (summaries: ReadonlyArray<object>) => {
  const merged = new Map<string, number>()

  for (const summary of summaries) {
    addCounts(summary, '', merged)
  }

  return Object.fromEntries(merged)
}
