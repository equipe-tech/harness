import type { CellId, InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { callKey } from './cell-collection.ts'
import { planCellCommit } from './cell-commit.ts'
import type { CellCompletion } from './cell-commit.ts'
import type { CellValues } from './cell-values.ts'
import { appendHistory } from './history-lineage.ts'
import { needsFullHistory, reopensArchive } from './run-history.ts'
import type { serverDatabase } from './thread-database.ts'
import { ThreadStoreError } from './thread-store-error.ts'

type History = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>['history']

type Base = Effect.Success<ReturnType<History['validate']>>

const discardedStarts = () => {
  const cells = new Set<CellId>()
  const calls = new Set<string>()
  const items = new Set<string>()

  const track = (events: ReadonlyArray<ThreadEvent>, saved: boolean) => {
    for (const event of events) {
      if (event._tag === 'CellStarted') {
        if (saved) {
          cells.delete(event.cellId)
        } else {
          cells.add(event.cellId)
        }
      } else if (event._tag === 'ToolCallStarted') {
        if (saved) {
          calls.delete(callKey(event.runId, event.toolCallId))
        } else {
          calls.add(callKey(event.runId, event.toolCallId))
        }
      } else if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
        if (saved) {
          items.delete(callKey(event.runId, event.item.toolCallId))
        } else {
          items.add(callKey(event.runId, event.item.toolCallId))
        }
      }
    }
  }

  const missingDelivery = (event: ThreadEventData) =>
    ('nested' in event && event.nested && cells.has(event.nested.cellId)) ||
    (event._tag === 'ToolCallFinished' &&
      event.cellDelivery &&
      cells.has(event.cellDelivery.cellId))

  const discardedCall = (event: ThreadEventData) => {
    if (!('toolCallId' in event)) {
      return false
    }

    const key = callKey(event.runId, event.toolCallId)

    return calls.has(key) || items.has(key)
  }

  const missing = (event: ThreadEventData) =>
    ('cellId' in event && cells.has(event.cellId)) ||
    discardedCall(event) ||
    ('replayOf' in event && event.replayOf && cells.has(event.replayOf)) ||
    missingDelivery(event)

  return {
    discard: (events: ReadonlyArray<ThreadEvent>) => track(events, false),
    reconcile: (events: ReadonlyArray<ThreadEvent>) => {
      if (cells.size || calls.size || items.size) {
        track(events, true)
      }
    },
    invalid: (events: ReadonlyArray<ThreadEventData>) =>
      (cells.size || calls.size || items.size) && events.some(missing),
  }
}

export const stagedHistory = (id: ThreadId, history: History) => {
  let base: Base | undefined
  let current: ReadonlyArray<ThreadEvent> = []
  let pending: Array<ThreadEvent> = []
  let confirmed: Array<ThreadEvent> = []
  let sizes: Array<number> = []
  let moved = false
  let refresh = false
  let after = 0
  let full = false
  const stopped = new Set<RunId>()
  const discarded = discardedStarts()
  let values: CellValues | undefined

  const read = () => {
    if (pending.length) {
      current = appendHistory(current, pending)

      pending = []
    }

    return current
  }

  const publish = (now: number) => {
    if (base?.trusted && !moved) {
      const complete = current.length + pending.length === base.events.length + confirmed.length

      history.publish(id, base, confirmed, sizes, now, complete ? read() : undefined)
    }

    confirmed = []

    sizes = []
  }

  const load = Effect.fnUntraced(function* (inputId?: InputId) {
    const saved = yield* history
      .validate(id, inputId)
      .pipe(Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })))

    if (saved.schema === undefined) {
      return yield* new ThreadStoreError({ operation: 'read', cause: 'Missing history version' })
    }

    full = needsFullHistory(saved.archive, { inputId })

    base = saved

    current = saved.events

    after = current.at(-1)?.sequence ?? 0

    pending = []

    moved = false

    refresh = false

    discarded.reconcile(current)
  })

  const append = (events: ReadonlyArray<ThreadEvent>) => {
    for (const event of events) {
      pending.push(event)

      after = event.sequence

      if (event._tag === 'RunCancelled' || event._tag === 'RunEnded') {
        stopped.add(event.runId)
      }

      if (event._tag === 'HistoryCompacted') {
        refresh = true
      }
    }

    refresh ||= reopensArchive(base?.archive, events)
  }

  const confirm = (
    events: ReadonlyArray<ThreadEvent>,
    lengths: ReadonlyArray<number>,
    changed: boolean,
  ) => {
    moved ||= changed

    if (moved) {
      values = undefined

      return
    }

    for (const event of events) {
      confirmed.push(event)
    }

    for (const length of lengths) {
      sizes.push(length)
    }
  }

  const retract = (events: ReadonlyArray<ThreadEvent>, cursor: number) => {
    for (const event of events) {
      if (event._tag === 'RunCancelled' || event._tag === 'RunEnded') {
        stopped.delete(event.runId)
      }
    }

    after = cursor

    values = undefined

    moved = true
  }

  const completion = (event: CellCompletion, stop: SharedArrayBuffer) =>
    planCellCommit(event, stopped.has(event.runId) ? 'Stopped' : 'Active', [], [], stop).event

  return {
    load,
    append,
    confirm,
    retract,
    completion,
    publish,
    discarded,
    moved: () => moved,
    loaded: () => base !== undefined,
    needsRead: (inputId?: InputId) =>
      !base?.trusted || moved || refresh || (!full && needsFullHistory(base.archive, { inputId })),
    cursor: () => ({
      after,
      schema: base?.schema ?? 0,
      revision: base?.revision ?? 0,
    }),
    snapshot: () => values,
    setSnapshot: (snapshot: CellValues | undefined) => {
      values = snapshot
    },
    read,
    reset: () => {
      base = undefined

      values = undefined

      current = []

      pending = []

      stopped.clear()

      moved = false

      refresh = false
    },
  }
}
