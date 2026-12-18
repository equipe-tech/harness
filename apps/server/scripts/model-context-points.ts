import type { ThreadEvent } from '@harness/contracts/thread-event'

type PointKind = 'compaction' | 'state' | 'response' | 'mark' | 'end'

export type Point = {
  readonly kind: PointKind
  readonly length: number
  readonly sequence: number
}

export type PointSampling = {
  readonly compactions: number
  readonly states: number
  readonly responses: number
}

const preservedTags = new Set<ThreadEvent['_tag']>([
  'QuestionAnswered',
  'TaskDelegated',
  'TaskFinished',
  'WorkerMessaged',
  'CellOutputLost',
  'AttachmentsWithheld',
  'RunCancelled',
  'InstructionsLoaded',
  'CommandSessionClosed',
])

const touchesPreservedState = (event: ThreadEvent) =>
  preservedTags.has(event._tag) ||
  (event._tag === 'CellEnded' && event.status === 'InterruptedByRestart')

export const evenly = <A>(items: ReadonlyArray<A>, count: number): ReadonlyArray<A> => {
  if (items.length <= count) {
    return items
  }

  if (count <= 1) {
    return count === 1 ? items.slice(-1) : []
  }

  return Array.from({ length: count }, (_, index) =>
    Math.round((index * (items.length - 1)) / (count - 1)),
  ).flatMap((index) => items.slice(index, index + 1))
}

const prefixLengths = (
  events: ReadonlyArray<ThreadEvent>,
  matches: (event: ThreadEvent) => boolean,
  offset: number,
) => events.flatMap((event, index) => (matches(event) ? [index + offset] : []))

export const evaluationPoints = (
  events: ReadonlyArray<ThreadEvent>,
  sampling: PointSampling,
  marks: ReadonlyArray<number> = [],
): ReadonlyArray<Point> => {
  const candidates: ReadonlyArray<readonly [PointKind, ReadonlyArray<number>]> = [
    [
      'compaction',
      evenly(
        prefixLengths(events, (event) => event._tag === 'HistoryCompacted', 0),
        sampling.compactions,
      ),
    ],
    ['state', evenly(prefixLengths(events, touchesPreservedState, 1), sampling.states)],
    [
      'response',
      evenly(
        prefixLengths(events, (event) => event._tag === 'ResponseEnded', 1),
        sampling.responses,
      ),
    ],
    ['mark', marks],
    ['end', [events.length]],
  ]

  const kinds = new Map<number, PointKind>()

  for (const [kind, lengths] of candidates) {
    for (const length of lengths) {
      if (length > 0 && !kinds.has(length)) {
        kinds.set(length, kind)
      }
    }
  }

  return [...kinds]
    .toSorted(([left], [right]) => left - right)
    .map(([length, kind]) => ({ kind, length, sequence: events[length - 1]?.sequence ?? 0 }))
}
