import type { CellId, InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Predicate } from 'effect'

import { archiveToolSources } from './archived-tool-sources.ts'
import { waitedCell } from './cell-collection.ts'
import { followHistory, operationalState } from './history-lineage.ts'
import type { OperationalState } from './operational-state.ts'
import { stopsQueue } from './queued-messages.ts'
import { recallToolName } from './thread-recall.ts'
import { projectThreadRun } from './thread-status.ts'

type Cut = Pick<NonNullable<OperationalState['compaction']>, 'sequence' | 'firstKept'>

export class ArchivedIds<Id extends string> {
  readonly #fingerprints: BigUint64Array

  constructor(ids: ReadonlySet<Id> | Uint8Array, previous?: ArchivedIds<Id>) {
    if (Predicate.isUint8Array(ids)) {
      this.#fingerprints = new BigUint64Array(new Uint8Array(ids).buffer)

      return
    }

    const prior = previous ? previous.#fingerprints : undefined
    let index = prior?.length ?? 0
    const fingerprints = new BigUint64Array(index + ids.size)

    if (prior) {
      fingerprints.set(prior)
    }

    for (const id of ids) {
      fingerprints[index++] = Bun.hash.wyhash(id)
    }

    this.#fingerprints = fingerprints.sort()
  }

  get characters() {
    return this.#fingerprints.byteLength / Uint16Array.BYTES_PER_ELEMENT
  }

  get bytes() {
    return new Uint8Array(this.#fingerprints.buffer)
  }

  has(id: Id) {
    const key = Bun.hash.wyhash(id)
    let low = 0
    let high = this.#fingerprints.length

    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      const value = this.#fingerprints[middle]

      if (value === key) {
        return true
      }

      if (value !== undefined && value < key) {
        low = middle + 1
      } else {
        high = middle
      }
    }

    return false
  }
}

export type Archive = {
  readonly cut: Cut
  readonly toolSources: Uint32Array | undefined
  readonly drafts: ArchivedIds<ResponseId>
  readonly runs: ArchivedIds<RunId>
  readonly responses: ArchivedIds<ResponseId>
  readonly cells: ArchivedIds<CellId>
  readonly journals: ArchivedIds<CellId>
  readonly inputs: ArchivedIds<InputId>
}

export type RunHistory = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly sizes: Uint32Array
  readonly characters: number
  readonly archive?: Archive
}

export type RunRead = { readonly inputId: InputId | undefined } | { readonly after: number }

export const needsFullHistory = (archive: Archive | undefined, run: RunRead | undefined) =>
  archive !== undefined &&
  (run === undefined ||
    ('after' in run
      ? run.after < archive.cut.firstKept - 1
      : run.inputId !== undefined && archive.inputs.has(run.inputId)))

const exchanges = new Set<ThreadEvent['_tag']>([
  'ItemCompleted',
  'ResponseEnded',
  'ResponseRetryScheduled',
  'ToolCallStarted',
  'ToolCallFinished',
  'CellStarted',
  'CellEnded',
  'CellOutputLost',
  'HistoryCompacted',
  'InstructionsLoaded',
  'ParentObserved',
])

const referencesRun = (event: ThreadEvent) =>
  'runId' in event && event._tag !== 'CommandSessionClosed'

const settlesRun = (
  event: ThreadEvent,
  firstKept: number,
  { queueHeld }: OperationalState,
): event is Extract<ThreadEvent, { _tag: 'RunEnded' | 'RunCancelled' }> =>
  event.sequence < firstKept &&
  (event._tag === 'RunEnded' || event._tag === 'RunCancelled') &&
  !(queueHeld && stopsQueue(event))

const settledRuns = (
  events: ReadonlyArray<ThreadEvent>,
  firstKept: number,
  state: OperationalState,
) => {
  const runs = new Set<RunId>()

  for (const event of events) {
    if (settlesRun(event, firstKept, state)) {
      runs.add(event.runId)
    } else if (referencesRun(event)) {
      runs.delete(event.runId)
    }
  }

  for (const items of state.calls.items.values()) {
    for (const { event } of items) {
      runs.delete(event.runId)
    }
  }

  for (const { latest } of state.calls.live.values()) {
    runs.delete(latest.runId)
  }

  for (const { runId } of state.cells.running.values()) {
    runs.delete(runId)
  }

  return runs
}

const settledInputs = (events: ReadonlyArray<ThreadEvent>, runs: ReadonlySet<RunId>) => {
  const states = new Map<InputId, 'Queued' | 'Accepted' | 'Keep'>()

  for (const event of events) {
    if (!('inputId' in event)) {
      continue
    }

    const { inputId } = event
    const state = states.get(inputId)

    if (state === undefined && event._tag === 'InputQueued' && event.account === undefined) {
      states.set(inputId, 'Queued')
    } else if (state === 'Queued' && event._tag === 'InputAccepted' && runs.has(event.runId)) {
      states.set(inputId, 'Accepted')
    } else {
      states.set(inputId, 'Keep')
    }
  }

  return states
}

const referencedCell = (event: ThreadEvent) => {
  if ('cellId' in event) {
    return event.cellId
  }

  if (event._tag === 'ToolCallStarted') {
    return event.nested?.cellId
  }

  if (event._tag === 'ToolCallFinished') {
    return event.nested?.cellId ?? event.cellDelivery?.cellId
  }

  return event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall'
    ? Option.getOrUndefined(waitedCell(event.item))
    : undefined
}

const keepJournal = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'CellEnded':
      return event.status !== 'Completed' || event.checkpoint !== undefined
    case 'CellOutputLost':
      return true
    case 'ToolCallStarted':
      return event.nested?.name === recallToolName
    default:
      return false
  }
}

const deliveredBefore = (
  events: ReadonlyArray<ThreadEvent>,
  firstKept: number,
  state: OperationalState,
) => {
  const collected = new Map<CellId, RunId>()

  for (const event of events) {
    if (event.sequence >= firstKept) {
      break
    }

    if (event._tag === 'ToolCallFinished' && event.cellDelivery?.status === 'Collected') {
      const { cellId } = event.cellDelivery

      if (!state.cells.cells.has(cellId) && !state.cells.running.has(cellId)) {
        collected.set(cellId, event.runId)
      }
    }
  }

  return collected
}

const collectedJournals = (
  events: ReadonlyArray<ThreadEvent>,
  firstKept: number,
  state: OperationalState,
) => {
  const collected = deliveredBefore(events, firstKept, state)

  for (const event of events) {
    const id = referencedCell(event)

    if (
      id !== undefined &&
      (event.sequence >= firstKept ||
        keepJournal(event) ||
        ('runId' in event && collected.get(id) !== event.runId))
    ) {
      collected.delete(id)
    }
  }

  for (const { latest } of state.calls.live.values()) {
    if (latest.nested) {
      collected.delete(latest.nested.cellId)
    }
  }

  return collected
}

const touchesJournal = (archive: Archive, event: ThreadEvent) => {
  const id = referencedCell(event)

  return id !== undefined && archive.journals.has(id)
}

const refersToArchive = (archive: Archive, event: ThreadEvent) => {
  if (event._tag === 'ResponseEnded') {
    return event.sequence > archive.cut.sequence && archive.drafts.has(event.responseId)
  }

  const cellId = referencedCell(event)

  return (
    (cellId !== undefined && archive.cells.has(cellId)) ||
    ('inputId' in event && archive.inputs.has(event.inputId)) ||
    (event._tag === 'ItemCompleted' && archive.responses.has(event.responseId))
  )
}

export const reopensArchive = (archive: Archive | undefined, events: ReadonlyArray<ThreadEvent>) =>
  archive !== undefined &&
  events.some(
    (event) =>
      (referencesRun(event) && archive.runs.has(event.runId)) ||
      (event._tag === 'HistoryCompacted' && event.firstKept < archive.cut.firstKept) ||
      touchesJournal(archive, event) ||
      refersToArchive(archive, event),
  )

const settledExchange = (events: ReadonlyArray<ThreadEvent>, runs: ReadonlySet<RunId>) => {
  const inputs = settledInputs(events, runs)
  const { lastRunId } = projectThreadRun(events)

  return (event: ThreadEvent) => {
    if ('inputId' in event) {
      return inputs.get(event.inputId) === 'Accepted'
    }

    if (!('runId' in event) || !runs.has(event.runId)) {
      return false
    }

    return event._tag === 'RunEnded'
      ? event.failure === undefined && event.runId !== lastRunId
      : exchanges.has(event._tag)
  }
}

export const identifierCharacters = ({
  runs,
  inputs,
  responses,
  cells,
  journals,
  drafts,
  toolSources,
}: Archive) =>
  runs.characters +
  inputs.characters +
  responses.characters +
  cells.characters +
  journals.characters +
  drafts.characters +
  (toolSources?.byteLength ?? 0) / Uint16Array.BYTES_PER_ELEMENT

const updatedArchive = (previous: Archive | undefined, { firstKept, sequence }: Cut) => {
  const runs = new Set<RunId>()
  const inputs = new Set<InputId>()
  const responses = new Set<ResponseId>()
  const cells = new Set<CellId>()
  const journals = new Set<CellId>()
  const drafts = new Set<ResponseId>()
  const tools = archiveToolSources(previous ? previous.toolSources : new Uint32Array())

  const remove = (event: ThreadEvent) => {
    tools.add(event)

    if ('runId' in event) {
      runs.add(event.runId)
    }

    if ('inputId' in event) {
      inputs.add(event.inputId)
    }

    if (event._tag === 'ItemCompleted') {
      responses.add(event.responseId)
    }

    const cellId = referencedCell(event)

    if (cellId !== undefined) {
      cells.add(cellId)
    }
  }

  return {
    remove,
    retain: (event: ThreadEvent) => {
      if (
        event._tag === 'ItemCompleted' &&
        event.sequence >= firstKept &&
        event.sequence < sequence
      ) {
        drafts.add(event.responseId)
      }
    },
    journal: (id: CellId, event: ThreadEvent) => {
      journals.add(id)

      tools.add(event)
    },
    finish: (): Archive => ({
      cut: { firstKept, sequence },
      toolSources: tools.finish(),
      runs: new ArchivedIds(runs, previous?.runs),
      inputs: new ArchivedIds(inputs, previous?.inputs),
      responses: new ArchivedIds(responses, previous?.responses),
      cells: new ArchivedIds(cells, previous?.cells),
      journals: new ArchivedIds(journals, previous?.journals),
      drafts: new ArchivedIds(drafts),
    }),
  }
}

const selectExchanges = (source: RunHistory, state: OperationalState, cut: Cut) => {
  const runs = settledRuns(source.events, cut.firstKept, state)
  const journals = collectedJournals(source.events, cut.firstKept, state)

  if (runs.size === 0 && journals.size === 0) {
    return undefined
  }

  const settled = settledExchange(source.events, runs)
  const draft = updatedArchive(source.archive, cut)
  const events: Array<ThreadEvent> = []
  const sizes: Array<number> = []
  let characters = 0

  for (const [index, event] of source.events.entries()) {
    const id = 'nested' in event ? event.nested?.cellId : undefined

    if (settled(event)) {
      draft.remove(event)
    } else if (id !== undefined && journals.has(id)) {
      draft.journal(id, event)
    } else {
      const size = source.sizes[index] ?? 0

      draft.retain(event)

      characters += size

      events.push(event)

      sizes.push(size)
    }
  }

  const archive = draft.finish()

  return {
    events,
    characters: characters + identifierCharacters(archive),
    sizes: Uint32Array.from(sizes),
    archive,
  }
}

const usableCut = (state: OperationalState, archive: Archive | undefined) => {
  const { compaction } = state

  return state.ordered &&
    !state.calls.irregular &&
    compaction !== undefined &&
    compaction.firstKept <= compaction.sequence &&
    compaction.firstKept > (archive?.cut.firstKept ?? 0)
    ? compaction
    : undefined
}

export const reduceRunHistory = (source: RunHistory): RunHistory => {
  const state = operationalState(source.events)
  const cut = state && usableCut(state, source.archive)

  if (!state || !cut) {
    return source
  }

  const reduced = selectExchanges(source, state, cut)

  if (
    !reduced ||
    reduced.characters >= source.characters ||
    reduced.events.some((event) => refersToArchive(reduced.archive, event))
  ) {
    return source
  }

  followHistory(undefined, reduced.events)

  return reduced
}
