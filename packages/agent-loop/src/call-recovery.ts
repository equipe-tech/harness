import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { HashMap, HashSet, Option } from 'effect'

import { callKey } from './cell-collection.ts'
import { copyOnWrite } from './copy-on-write-map.ts'

type CallItem = Extract<ThreadEvent, { _tag: 'ItemCompleted' }>

type CallProgress = Extract<ThreadEvent, { _tag: 'ToolCallStarted' | 'ToolCallFinished' }>

type OpenItem = { readonly index: number; readonly event: CallItem }

type LiveCall = { readonly first: number; readonly latest: CallProgress }

type FinishedCall = Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>

export type CallRecovery = {
  readonly items: ReadonlyMap<string, ReadonlyArray<OpenItem>>
  readonly live: ReadonlyMap<string, LiveCall>
  readonly finished: HashMap.HashMap<RunId, HashMap.HashMap<string, number>>
  readonly ended: HashSet.HashSet<RunId>
  readonly irregular: boolean
}

export const emptyCallRecovery: CallRecovery = {
  items: new Map(),
  live: new Map(),
  finished: HashMap.empty(),
  ended: HashSet.empty(),
  irregular: false,
}

export const callRecoveryDraft = (recovery: CallRecovery) => {
  const items = copyOnWrite(recovery.items)
  const live = copyOnWrite(recovery.live)
  let { finished, ended, irregular } = recovery

  const finishedIn = (runId: RunId) =>
    Option.getOrElse(HashMap.get(finished, runId), () => HashMap.empty<string, number>())

  const unknown = (runId: RunId) => HashSet.has(ended, runId)

  const finish = (runId: RunId, key: string, first: number) => {
    if (!unknown(runId)) {
      finished = HashMap.set(finished, runId, HashMap.set(finishedIn(runId), key, first))
    }
  }

  const reopen = (runId: RunId, key: string) => {
    finished = HashMap.set(finished, runId, HashMap.remove(finishedIn(runId), key))
  }

  const addItem = (event: CallItem, index: number) => {
    if (event.item._tag !== 'ToolCall') {
      return
    }

    const key = callKey(event.runId, event.item.toolCallId)

    if (HashMap.has(finishedIn(event.runId), key)) {
      return
    }

    if (!live.read().has(key) && unknown(event.runId)) {
      irregular = true

      return
    }

    items.write().set(key, [...(items.read().get(key) ?? []), { index, event }])
  }

  const start = (event: Extract<CallProgress, { _tag: 'ToolCallStarted' }>, index: number) => {
    const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
    const current = live.read().get(key)
    const settled = Option.getOrUndefined(HashMap.get(finishedIn(event.runId), key))

    if (current !== undefined) {
      live.write().set(key, { first: current.first, latest: event })
    } else if (settled !== undefined && event.nested !== undefined) {
      reopen(event.runId, key)

      live.write().set(key, { first: settled, latest: event })
    } else if (settled !== undefined || unknown(event.runId)) {
      irregular = true
    } else {
      live.write().set(key, { first: index, latest: event })
    }
  }

  const end = (event: Extract<CallProgress, { _tag: 'ToolCallFinished' }>, index: number) => {
    const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
    const current = live.read().get(key)

    if (current !== undefined) {
      live.write().delete(key)
    }

    if (items.read().has(key)) {
      items.write().delete(key)
    }

    if (!HashMap.has(finishedIn(event.runId), key)) {
      finish(event.runId, key, current?.first ?? index)
    }
  }

  const close = (runId: RunId) => {
    ended = HashSet.add(ended, runId)

    finished = HashMap.remove(finished, runId)
  }

  const advance = (event: ThreadEvent, index: number) => {
    switch (event._tag) {
      case 'ItemCompleted':
        return addItem(event, index)
      case 'ToolCallStarted':
        return start(event, index)
      case 'ToolCallFinished':
        return end(event, index)
      case 'RunEnded':
      case 'RunCancelled':
        return close(event.runId)
      default:
        return undefined
    }
  }

  const publish = (): CallRecovery => ({
    items: items.read(),
    live: live.read(),
    finished,
    ended,
    irregular,
  })

  return { advance, publish }
}

const interrupted = { _tag: 'InterruptedByRestart' } as const

export const recoveredCalls = (
  recovery: CallRecovery,
  parked: ReadonlySet<string>,
): ReadonlyArray<FinishedCall> => {
  const open = Array.from(recovery.items.values())
    .flat()
    .sort((left, right) => left.index - right.index)

  const calls = open.flatMap(({ event: { runId, item } }): ReadonlyArray<FinishedCall> => {
    if (item._tag !== 'ToolCall') {
      return []
    }

    const key = callKey(runId, item.toolCallId)

    return parked.has(key)
      ? []
      : [
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId: item.toolCallId,
            outcome: recovery.live.has(key) ? interrupted : { _tag: 'NotRunAfterRestart' },
          },
        ]
  })

  const cells = Array.from(recovery.live.values())
    .filter(({ latest }) => latest._tag === 'ToolCallStarted' && latest.nested !== undefined)
    .sort((left, right) => left.first - right.first)
    .flatMap(({ latest }): ReadonlyArray<FinishedCall> => {
      if (latest._tag !== 'ToolCallStarted' || latest.nested === undefined) {
        return []
      }

      const { cellId, line } = latest.nested

      return [
        {
          _tag: 'ToolCallFinished',
          runId: latest.runId,
          toolCallId: latest.toolCallId,
          nested: { cellId, line },
          outcome: interrupted,
        },
      ]
    })

  return [...calls, ...cells]
}
