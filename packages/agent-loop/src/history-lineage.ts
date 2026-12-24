import type { ThreadEvent } from '@harness/contracts/thread-event'

import { emptyOperationalState, extendOperationalState } from './operational-state.ts'
import type { OperationalState } from './operational-state.ts'

type History = ReadonlyArray<ThreadEvent>

export type HistorySnapshot = {
  readonly state: OperationalState
  readonly lineage: object
  readonly ancestors: ReadonlyArray<WeakRef<History>>
}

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

const nearestAncestor = (events: History, end: number) => {
  const ancestors = snapshots.get(events)?.ancestors

  if (ancestors) {
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const history = ancestors[index]?.deref()

      if (history && history.length <= end) {
        return history
      }
    }
  }

  return undefined
}

export const historyPrefix = (events: History, end: number): History => {
  if (end === events.length) {
    return events
  }

  const previous = nearestAncestor(events, end)

  if (!previous || end - previous.length > searchDepth) {
    return events.slice(0, end)
  }

  return previous.length === end
    ? previous
    : appendHistory(previous, events.slice(previous.length, end))
}

export const sharesPrefix = (history: History, source: History) => {
  if (source === history || nearestAncestor(history, source.length) === source) {
    return true
  }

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

const extend = (
  base: HistorySnapshot | undefined,
  history: History,
  ancestors: HistorySnapshot['ancestors'] = [],
): HistorySnapshot => ({
  state: extendOperationalState(base?.state ?? emptyOperationalState, history),
  lineage: base?.lineage ?? {},
  ancestors,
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

const continuedFrom = (source: History, history: History, added: History) => {
  if (nearestAncestor(source, history.length) !== history) {
    return false
  }

  for (let index = history.length; index < source.length; index += 1) {
    if (source[index] !== added[index - history.length]) {
      return false
    }
  }

  return true
}

const continuation = (history: History, added: History) => {
  for (let index = added.length - 1; index >= 0; index -= 1) {
    const event = added[index]
    const source = event === undefined ? undefined : tails.get(event)?.source.deref()

    if (
      source?.length === history.length + index + 1 &&
      snapshots.get(source) &&
      continuedFrom(source, history, added)
    ) {
      return source
    }
  }

  return undefined
}

const extendWith = (history: History, added: History) => {
  const events = history.concat(added)
  const source = snapshots.get(history)

  if (source) {
    const ancestors = source.ancestors.slice(1 - searchDepth)

    ancestors.push(new WeakRef(history))

    publish(events, extend(source, events, ancestors))
  }

  return events
}

export const appendHistory = (history: History, added: History) => {
  if (added.length === 0) {
    return history
  }

  const known = snapshots.get(history) ? continuation(history, added) : undefined

  if (known === undefined) {
    return extendWith(history, added)
  }

  const rest = known.length - history.length

  return rest === added.length ? known : extendWith(known, added.slice(rest))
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
