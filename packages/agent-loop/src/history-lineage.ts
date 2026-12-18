import type { ThreadEvent } from '@harness/contracts/thread-event'

import { emptyOperationalState, extendOperationalState } from './operational-state.ts'
import type { OperationalState } from './operational-state.ts'

type History = ReadonlyArray<ThreadEvent>

type Tail = { readonly state: WeakRef<OperationalState>; readonly source: WeakRef<History> }

const searchDepth = 64

const states = new WeakMap<History, OperationalState | null>()
const tails = new WeakMap<ThreadEvent, Tail>()

const publish = (history: History, state: OperationalState) => {
  states.set(history, state)

  const last = history.at(-1)

  if (last !== undefined) {
    tails.set(last, { state: new WeakRef(state), source: new WeakRef(history) })
  }

  return state
}

const sharesPrefix = (history: History, source: History, length: number) => {
  for (let index = length - 1; index >= 0; index -= 1) {
    if (history[index] !== source[index]) {
      return false
    }
  }

  return true
}

const ancestor = (history: History, index: number) => {
  const event = history[index]
  const tail = event === undefined ? undefined : tails.get(event)
  const state = tail?.state.deref()
  const source = tail?.source.deref()

  return state !== undefined &&
    source !== undefined &&
    state.length === index + 1 &&
    sharesPrefix(history, source, state.length)
    ? state
    : undefined
}

const discover = (history: History) => {
  const floor = Math.max(0, history.length - searchDepth)

  for (let index = history.length - 1; index >= floor; index -= 1) {
    const state = ancestor(history, index)

    if (state !== undefined) {
      return state.length === history.length ? state : extendOperationalState(state, history)
    }
  }

  return undefined
}

export const followHistory = (previous: History | undefined, next: History) => {
  if (previous === next) {
    return
  }

  const base = previous === undefined ? undefined : states.get(previous)

  publish(next, extendOperationalState(base ?? emptyOperationalState, next))
}

export const operationalState = (history: History): OperationalState | undefined => {
  const known = states.get(history)

  if (known !== undefined) {
    return known ?? undefined
  }

  const found = discover(history)

  if (found === undefined) {
    states.set(history, null)

    return undefined
  }

  return publish(history, found)
}
