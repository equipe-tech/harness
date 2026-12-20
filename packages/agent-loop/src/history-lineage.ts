import type { ThreadEvent } from '@harness/contracts/thread-event'

import { emptyOperationalState, extendOperationalState } from './operational-state.ts'
import type { OperationalState } from './operational-state.ts'

type History = ReadonlyArray<ThreadEvent>

export type HistorySnapshot = { readonly state: OperationalState; readonly lineage: object }

type Tail = { readonly snapshot: WeakRef<HistorySnapshot>; readonly source: WeakRef<History> }

const searchDepth = 64

const snapshots = new WeakMap<History, HistorySnapshot | null>()
const tails = new WeakMap<ThreadEvent, Tail>()

const publish = (history: History, snapshot: HistorySnapshot) => {
  snapshots.set(history, snapshot)

  const last = history.at(-1)

  if (last !== undefined) {
    tails.set(last, { snapshot: new WeakRef(snapshot), source: new WeakRef(history) })
  }

  return snapshot
}

export const sharesPrefix = (history: History, source: History) => {
  for (let index = source.length - 1; index >= 0; index -= 1) {
    if (history[index] !== source[index]) {
      return false
    }
  }

  return true
}

const ancestor = (history: History, index: number) => {
  const event = history[index]
  const tail = event === undefined ? undefined : tails.get(event)
  const snapshot = tail?.snapshot.deref()
  const source = tail?.source.deref()

  return snapshot !== undefined &&
    source !== undefined &&
    snapshot.state.length === index + 1 &&
    sharesPrefix(history, source)
    ? snapshot
    : undefined
}

const extend = (base: HistorySnapshot | undefined, history: History): HistorySnapshot => ({
  state: extendOperationalState(base?.state ?? emptyOperationalState, history),
  lineage: base?.lineage ?? {},
})

const discover = (history: History) => {
  const floor = Math.max(0, history.length - searchDepth)

  for (let index = history.length - 1; index >= floor; index -= 1) {
    const snapshot = ancestor(history, index)

    if (snapshot !== undefined) {
      return snapshot.state.length === history.length ? snapshot : extend(snapshot, history)
    }
  }

  return undefined
}

export const followHistory = (previous: History | undefined, next: History) => {
  if (previous === next) {
    return
  }

  const base = previous === undefined ? undefined : snapshots.get(previous)

  publish(next, extend(base ?? undefined, next))
}

export const appendHistory = (history: History, added: History) => {
  if (added.length === 0) {
    return history
  }

  const events = history.concat(added)
  const source = snapshots.get(history)

  if (source) {
    publish(events, extend(source, events))
  }

  return events
}

export const historySnapshot = (history: History): HistorySnapshot | undefined => {
  const known = snapshots.get(history)

  if (known !== undefined) {
    return known ?? undefined
  }

  const found = discover(history)

  if (found === undefined) {
    snapshots.set(history, null)

    return undefined
  }

  return publish(history, found)
}

export const operationalState = (history: History) => historySnapshot(history)?.state
