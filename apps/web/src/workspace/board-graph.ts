import { Order } from 'effect'

import { waitsFor } from './board-lanes.ts'
import type { BoardLane, LaneState } from './board-lanes.ts'

type RailTone = 'Past' | 'Live' | 'Ask' | 'Failed' | 'Next'

export type Rail = {
  readonly track: number
  readonly above: RailTone | undefined
  readonly below: RailTone | undefined
}

type Curve = { readonly track: number; readonly tone: RailTone; readonly path: string }

type Rails = { readonly key: string; readonly rails: ReadonlyArray<Rail> }

export type BoardRow =
  | (Rails & { readonly _tag: 'Earlier'; readonly count: number })
  | (Rails & { readonly _tag: 'Lane'; readonly lane: BoardLane; readonly track: number })
  | (Rails & { readonly _tag: 'Now'; readonly curves: ReadonlyArray<Curve> })
  | (Rails & { readonly _tag: 'Merge'; readonly curves: ReadonlyArray<Curve> })

const lastTrack = 6
const mainCentre = 14
const curveReach = 18
export const branchHeight = 38
export const mergeHeight = 30

const trackCentre = (track: number) => mainCentre + (track === 0 ? 0 : 16 + (track - 1) * 14)

const laneTones: Partial<Record<LaneState, RailTone>> = {
  Asks: 'Ask',
  Failed: 'Failed',
  Working: 'Live',
}

const toneOf = ({ state }: BoardLane) => laneTones[state] ?? 'Next'

const handle = (index: number, count: number) => {
  const degrees = count === 1 ? 45 : 70 - (50 * index) / (count - 1)
  const angle = (degrees * Math.PI) / 180

  return {
    x: mainCentre + Math.round(curveReach * Math.cos(angle)),
    y: Math.round(curveReach * Math.sin(angle)),
  }
}

const branches = (tracks: ReadonlyArray<{ readonly track: number; readonly tone: RailTone }>) =>
  tracks.map(({ track, tone }, index): Curve => {
    const { x, y } = handle(index, tracks.length)
    const end = trackCentre(track)
    const middle = branchHeight / 2

    return {
      track,
      tone,
      path: `M${mainCentre} 0C${x} ${y} ${end} ${middle} ${end} ${branchHeight}`,
    }
  })

const merges = (tracks: ReadonlyArray<number>) =>
  tracks.map((track, index): Curve => {
    const { x, y } = handle(index, tracks.length)
    const start = trackCentre(track)
    const middle = mergeHeight / 2

    return {
      track,
      tone: 'Next',
      path: `M${start} 0C${start} ${middle} ${x} ${mergeHeight - y} ${mainCentre} ${mergeHeight}`,
    }
  })

type LiveLane = { readonly lane: BoardLane; readonly target: number }

const liveOrder = Order.combineAll<LiveLane>([
  Order.mapInput(Order.Number, ({ target }) => target),
  Order.mapInput(Order.Number, ({ lane }) => (lane.state === 'Asks' ? 0 : 1)),
  Order.mapInput(Order.Number, ({ lane }) => lane.order),
])

const mergeTarget = (lane: BoardLane, upcoming: ReadonlyArray<BoardLane>) => {
  const target = upcoming.findIndex((next) => waitsFor(next, lane))

  return target === -1 ? Number.POSITIVE_INFINITY : target
}

const upcomingStates = new Set<LaneState>(['Planned', 'NeedsUser'])

const main = (above: RailTone | undefined, below: RailTone | undefined): Rail => ({
  track: 0,
  above,
  below,
})

const waiting = (end: number) => (end === -1 ? undefined : 'Next')

export const boardGraph = (
  lanes: ReadonlyArray<BoardLane>,
  question: BoardLane | undefined,
  earlier: number,
) => {
  const past = lanes.filter(({ state }) => state === 'Done')
  const upcoming = lanes.filter(({ state }) => upcomingStates.has(state))

  const working = lanes
    .flatMap((lane): ReadonlyArray<LiveLane> =>
      laneTones[lane.state] ? [{ lane, target: mergeTarget(lane, upcoming) }] : [],
    )
    .toSorted(liveOrder)

  const live = question
    ? [{ lane: question, target: Number.POSITIVE_INFINITY }, ...working]
    : working

  const tracks = Array.from({ length: Math.min(live.length, lastTrack) }, (_, index) => {
    const members = live.flatMap((entry, position) =>
      Math.min(position + 1, lastTrack) === index + 1 ? [{ ...entry, position }] : [],
    )

    const targets = members.map(({ target }) => target).filter(Number.isFinite)

    return { track: index + 1, members, targets, end: Math.max(-1, ...targets) }
  })

  const ahead = upcoming.length > 0 ? 'Next' : undefined

  const railsBeside = (row: number) =>
    tracks.map(({ track, members, end }): Rail => {
      const own = members.find(({ position }) => position === row)
      const next = members.find(({ position }) => position > row)
      const below = next ? toneOf(next.lane) : waiting(end)

      return { track, above: own ? toneOf(own.lane) : below, below }
    })

  const railsPast = (row: number) =>
    tracks.flatMap(({ track, end }): ReadonlyArray<Rail> =>
      end > row ? [{ track, above: 'Next', below: 'Next' }] : [],
    )

  const pastRows = past.slice(earlier).map((lane, index): BoardRow => ({
    _tag: 'Lane',
    key: lane.key,
    lane,
    track: 0,
    rails: [main(index > 0 || earlier > 0 ? 'Past' : undefined, 'Past')],
  }))

  const liveRows = live.map(({ lane }, index): BoardRow => ({
    _tag: 'Lane',
    key: lane.key,
    lane,
    track: Math.min(index + 1, lastTrack),
    rails: [main(ahead, ahead), ...railsBeside(index)],
  }))

  const plannedRows = upcoming.flatMap((lane, index): ReadonlyArray<BoardRow> => {
    const merging = tracks
      .filter(({ targets }) => targets.includes(index))
      .map(({ track }) => track)

    const rails = railsPast(index)
    const last = index === upcoming.length - 1

    const row: BoardRow = {
      _tag: 'Lane',
      key: lane.key,
      lane,
      track: 0,
      rails: [main('Next', last ? undefined : 'Next'), ...rails],
    }

    return merging.length === 0
      ? [row]
      : [
          {
            _tag: 'Merge',
            key: `merge-${lane.key}`,
            rails: [main('Next', 'Next'), ...rails],
            curves: merges(merging),
          },
          row,
        ]
  })

  const rows: ReadonlyArray<BoardRow> = [
    ...(earlier > 0
      ? [
          {
            _tag: 'Earlier' as const,
            key: 'earlier',
            count: earlier,
            rails: [main(undefined, 'Past')],
          },
        ]
      : []),
    ...pastRows,
    {
      _tag: 'Now',
      key: 'now',
      rails: [main(past.length > 0 ? 'Past' : undefined, ahead)],
      curves: branches(
        tracks.flatMap(({ track, members: [first] }) =>
          first ? [{ track, tone: toneOf(first.lane) }] : [],
        ),
      ),
    },
    ...liveRows,
    ...plannedRows,
  ]

  return { rows, tracks: tracks.length }
}
