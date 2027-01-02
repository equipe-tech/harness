import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

const markerLength = 1024

const decodeMarker = Schema.decodeUnknownOption(
  Schema.fromJsonString(ThreadEventData.cases.HistoryRewound),
)

type Row = { readonly sequence: number; readonly payload: string | null }

const firstRemoved = ({ payload }: Row) =>
  payload !== null && payload.length <= markerLength && payload.includes('"HistoryRewound"')
    ? Option.getOrUndefined(decodeMarker(payload))?.first
    : undefined

export const activeRows = <A extends Row>(rows: ReadonlyArray<A>): ReadonlyArray<A> => {
  let active: Array<A> | undefined

  for (const [index, row] of rows.entries()) {
    const first = firstRemoved(row)

    if (first !== undefined) {
      active ??= rows.slice(0, index)

      active.length = active.findLastIndex(({ sequence }) => sequence < first) + 1
    }

    active?.push(row)
  }

  return active ?? rows
}

export const rewindsHistory = (events: ReadonlyArray<ThreadEvent>) =>
  events.some(({ _tag }) => _tag === 'HistoryRewound')
