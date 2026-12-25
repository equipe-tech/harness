import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { ThreadFrame, ThreadPart } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Schema, Stream } from 'effect'

const wholeBytes = 64 * 1024
const latestBytes = 32 * 1024
const smallestPart = 16 * 1024
const partNanos = 4_000_000_000

const encodeThread = Schema.encodeEffect(Schema.fromJsonString(ThreadDetail))

const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

const latestEntries = (detail: ThreadDetail) => {
  const { timeline } = detail
  let bytes = encodedBytes({ ...detail, timeline: [] })

  const older = timeline.findLastIndex((entry) => {
    bytes += encodedBytes(entry)

    return bytes > latestBytes
  })

  return timeline.slice(older + 1)
}

type Sent = { readonly end: number; readonly length: number; readonly at: bigint }

type Step = readonly [ReadonlyArray<ThreadPart>, Option.Option<Sent>]

const latestPart = (detail: ThreadDetail, at: bigint): Step => {
  const timeline = latestEntries(detail)

  if (timeline.length === 0) {
    return [[], Option.some({ end: 0, length: 0, at })]
  }

  const thread = { ...detail, timeline }
  const { length } = JSON.stringify(thread)

  return [[{ _tag: 'Latest', thread }], Option.some({ end: 0, length, at })]
}

const nextPart = (encoded: string, sent: Sent, at: bigint): Step => {
  const lengthInTime = (sent.length * partNanos) / Math.max(1, Number(at - sent.at))
  const end = sent.end + Math.max(smallestPart, Math.floor(lengthInTime))
  const text = encoded.slice(sent.end, end)
  const last = end >= encoded.length

  return [
    [{ _tag: 'Part', text, last }],
    last ? Option.none() : Option.some({ end, length: text.length, at }),
  ]
}

const threadParts = (detail: ThreadDetail, encoded: string) =>
  Stream.paginate(Option.none<Sent>(), (sent) =>
    Effect.map(Clock.monotonicTimeNanos, (at) => {
      const [parts, next] = Option.match(sent, {
        onNone: () => latestPart(detail, at),
        onSome: (previous) => nextPart(encoded, previous, at),
      })

      return [parts, Option.map(next, Option.some)] as const
    }),
  )

const detailParts = (detail: ThreadDetail) =>
  Effect.map(
    Effect.orDie(encodeThread(detail)),
    (encoded): Stream.Stream<ThreadFrame | ThreadPart> =>
      Buffer.byteLength(encoded) > wholeBytes
        ? threadParts(detail, encoded)
        : Stream.make({ _tag: 'Detail', thread: detail }),
  )

export const sendInParts = <E, R>(frames: Stream.Stream<ThreadFrame, E, R>) =>
  Stream.flatMap(frames, (frame): Stream.Stream<ThreadFrame | ThreadPart> =>
    frame._tag === 'Detail' ? Stream.unwrap(detailParts(frame.thread)) : Stream.succeed(frame),
  )
