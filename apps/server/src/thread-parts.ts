import { diffTimeline } from '@harness/contracts/timeline-patch'
import type { ThreadDetail, ThreadFrame, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Stream } from 'effect'

import { itemWeight, timelineWeight } from './timeline-bases.ts'

const firstPartWeight = 64 * 1024
const partNanos = 4_000_000_000

type Timeline = ThreadDetail['timeline']

type Tail = { readonly timeline: Timeline; readonly weight: number }

const latestSteps = (work: Extract<TimelineEntry, { _tag: 'Work' }>, budget: number): Tail => {
  let start = work.steps.length
  let weight = itemWeight(work)

  for (const step of work.steps.toReversed()) {
    if (weight >= budget) {
      break
    }

    start--

    weight += itemWeight(step)
  }

  return { timeline: [start === 0 ? work : { ...work, steps: work.steps.slice(start) }], weight }
}

const latestEntries = (timeline: Timeline, budget: number): Tail => {
  const kept: Array<TimelineEntry> = []
  let weight = 0

  for (const entry of timeline.toReversed()) {
    if (weight >= budget) {
      return { timeline: kept.toReversed(), weight }
    }

    const latest =
      entry._tag === 'Work'
        ? latestSteps(entry, budget - weight)
        : { timeline: [entry], weight: itemWeight(entry) }

    kept.push(...latest.timeline)

    weight += latest.weight
  }

  return { timeline: kept.at(-1) === timeline[0] ? timeline : kept.toReversed(), weight }
}

type Sent = Tail & { readonly part: number; readonly at: bigint }

const threadParts = (detail: ThreadDetail) => {
  const { timeline, workerProfiles: _workerProfiles, ...thread } = detail

  const partFrame = (sent: Sent | undefined, tail: Tail): ThreadFrame => {
    const incomplete = tail.timeline !== timeline && { incomplete: true as const }

    return sent === undefined
      ? { _tag: 'Detail', thread: { ...detail, timeline: tail.timeline }, ...incomplete }
      : {
          _tag: 'Patch',
          from: thread.sequence,
          thread,
          timeline: diffTimeline(sent.timeline, tail.timeline),
          ...incomplete,
        }
  }

  return Stream.paginate<Sent | undefined, ThreadFrame>(undefined, (sent) =>
    Effect.map(Clock.monotonicTimeNanos, (at) => {
      const weight = sent?.weight ?? 0

      const part = sent
        ? (sent.part * partNanos) / Math.max(1, Number(at - sent.at))
        : firstPartWeight

      const tail = latestEntries(timeline, weight + part)

      return [
        [partFrame(sent, tail)],
        tail.timeline === timeline
          ? Option.none()
          : Option.some({ ...tail, part: tail.weight - weight, at }),
      ]
    }),
  )
}

export const sendInParts = <E, R>(frames: Stream.Stream<ThreadFrame, E, R>) =>
  Stream.flatMap(frames, (frame) =>
    frame._tag === 'Detail' && timelineWeight(frame.thread.timeline) > firstPartWeight
      ? threadParts(frame.thread)
      : Stream.succeed(frame),
  )
