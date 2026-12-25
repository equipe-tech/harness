import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail, workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import type { ThreadFrame, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Queue, Redacted, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { access, setup } from './attachments.fixture.ts'
import { runTimed } from './scenario.test-utils.ts'
import { threadDetail } from './thread-detail.fixture.ts'
import { sendInParts } from './thread-parts.ts'

const text = (length: number) => 'word '.repeat(length).slice(0, length)

const thought = (sequence: number, length: number) =>
  ({ _tag: 'Thought', sequence, text: text(length) }) as const

const message = (sequence: number, length: number): TimelineEntry => ({
  _tag: 'Message',
  sequence,
  role: 'Assistant',
  text: text(length),
  sentAt: null,
})

const work = (sequence: number, steps: number, length: number): TimelineEntry => ({
  _tag: 'Work',
  sequence,
  steps: Array.from({ length: steps }, (_, index) => thought(sequence + index, length)),
  open: false,
  startedAt: null,
  finishedAt: null,
})

const timelineOf = (blocks: ReadonlyArray<readonly [steps: number, length: number]>) => {
  let sequence = 1

  return blocks.map(([steps, length]) => {
    const entry = steps === 0 ? message(sequence, length) : work(sequence, steps, length)

    sequence += Math.max(1, steps)

    return entry
  })
}

type Link = { readonly bytesPerMillisecond: number; readonly roundTrip: number }

const slow: Link = { bytesPerMillisecond: 50, roundTrip: 400 }

const decodeThread = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadDetail))

const receive = (thread: ThreadDetail, { bytesPerMillisecond, roundTrip }: Link) =>
  Effect.gen(function* () {
    const pull = yield* Stream.toPull(
      sendInParts(Stream.make<[ThreadFrame]>({ _tag: 'Detail', thread })),
    )

    const seconds: Array<number> = []
    const tags: Array<string> = []
    let latest: ThreadDetail | undefined
    let text = ''

    while (true) {
      const [frame] = yield* pull
      const taken = Buffer.byteLength(JSON.stringify(frame)) / bytesPerMillisecond + roundTrip

      seconds.push(taken / 1000)

      tags.push(frame._tag)

      if (frame._tag === 'Latest') {
        latest = frame.thread
      } else if (frame._tag === 'Part') {
        text += frame.text

        if (frame.last) {
          return { tags, seconds, latest, held: decodeThread(text) }
        }
      }

      yield* TestClock.adjust(taken)
    }
  }).pipe(runTimed, Effect.runPromise)

const answer = (sequence: number, length: number): TimelineEntry => ({
  _tag: 'Answer',
  sequence,
  questions: [],
  reply: { _tag: 'Text', text: text(length) },
})

const turns: ReadonlyArray<readonly [steps: number, length: number]> = Array.from(
  { length: 300 },
  (_, turn) =>
    [
      [0, 300],
      [1 + (turn % 40), 500],
      [0, 40 * (turn % 97)],
    ] as const,
).flat()

const threads = {
  manyTurns: { ...threadDetail, timeline: timelineOf(turns) },
  oneLongRun: {
    ...threadDetail,
    timeline: timelineOf([
      [0, 400],
      [2000, 700],
    ]),
  },
  oneHugeMessage: { ...threadDetail, timeline: timelineOf([[0, 900_000]]) },
  largeMessageBeforeSmallOnes: {
    ...threadDetail,
    timeline: timelineOf([
      [0, 80_000],
      [0, 15_000],
    ]),
  },
  largeAnswers: {
    ...threadDetail,
    timeline: [
      ...Array.from({ length: 200 }, (_, index) => answer(index + 1, 4000)),
      message(201, 100),
    ],
  },
  largeDraft: {
    ...threadDetail,
    streaming: text(75_000),
    timeline: timelineOf(turns.slice(0, 90)),
  },
  wideText: {
    ...threadDetail,
    timeline: Array.from({ length: 200 }, (_, index) => ({
      ...message(index + 1, 1),
      text: '\u{1F9EA}\u6F22"\n'.repeat(300),
    })),
  },
  hugeWideMessage: {
    ...threadDetail,
    timeline: [{ ...message(1, 1), text: '\u6F22'.repeat(90_000) }],
  },
  hugeQuotedMessage: {
    ...threadDetail,
    timeline: [{ ...message(1, 1), text: '"\\'.repeat(45_000) }],
  },
  wideTextAfterPlainText: {
    ...threadDetail,
    timeline: [message(1, 90_000), { ...message(2, 1), text: '\u6F22'.repeat(90_000) }],
  },
}

test.each(Object.entries(threads))(
  'every message of a large thread stays well below the ping timeout and rebuilds it: %s',
  async (_name, thread) => {
    for (const link of [
      { bytesPerMillisecond: 1_000_000, roundTrip: 1 },
      slow,
      { bytesPerMillisecond: 6, roundTrip: 1000 },
      { bytesPerMillisecond: 3, roundTrip: 1000 },
    ]) {
      const { held, seconds, latest } = await receive(thread, link)

      expect(held).toEqual(thread)
      expect(Math.max(...seconds)).toBeLessThan(14)

      const shown = latest?.timeline.length ?? 0

      expect(latest).toEqual(
        shown === 0 ? undefined : { ...thread, timeline: thread.timeline.slice(-shown) },
      )
    }
  },
)

test('the latest entries come first unless none fits, and a fast link gets the rest at once', async () => {
  const link = { bytesPerMillisecond: 1_000_000, roundTrip: 1 }

  const fast = await receive(threads.manyTurns, link)

  const huge = await receive(threads.oneHugeMessage, link)

  expect(fast.tags).toEqual(['Latest', 'Part'])
  expect(huge.tags[0]).toBe('Part')
})

test('the first message keeps every newest entry that fits', async () => {
  const timeline = timelineOf([
    [0, 80_000],
    [0, 4000],
    [0, 15_000],
    [0, 15_000],
  ])

  const { latest } = await receive({ ...threadDetail, timeline }, slow)

  expect(latest?.timeline.map(({ sequence }) => sequence)).toEqual([3, 4])
})

test('a small thread and the frames after a detail pass unchanged', async () => {
  const frames: ReadonlyArray<ThreadFrame> = [
    { _tag: 'Detail', thread: { ...threadDetail, timeline: timelineOf([[0, 900]]) } },
    { _tag: 'Streaming', from: 0, text: 'x'.repeat(200_000) },
    { _tag: 'Metadata', id: threadDetail.id, sequence: 1, status: 'Done' },
  ]

  const sent = await Effect.runPromise(Stream.runCollect(sendInParts(Stream.fromIterable(frames))))

  expect(sent).toEqual([...frames])
})

const Reply = Schema.fromJsonString(
  Schema.Struct({
    requestId: Schema.String,
    values: Schema.Tuple([Schema.Struct({ _tag: Schema.String })]),
  }),
)

test('only a client that asks for parts gets them, each after it acknowledged the previous one', () =>
  Effect.gen(function* () {
    const { url, store, id, other } = yield* setup()
    const inputId = InputId.make('long')
    const address = new URL(workspaceSocketPath, url)

    address.protocol = 'ws:'

    yield* store.appendBatch(id, [
      {
        _tag: 'InputQueued',
        inputId,
        text: text(200_000),
        delivery: 'FollowUp',
        attachments: [],
        mentions: [],
      },
      { _tag: 'InputAccepted', inputId, runId: RunId.make('long') },
    ])

    const replies = yield* Queue.unbounded<string>()

    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(address, { headers: { Origin: url.origin } })),
      (open) => Effect.sync(() => open.close()),
    )

    socket.addEventListener('message', ({ data }) => Queue.offerUnsafe(replies, String(data)))

    const next = Effect.map(
      Effect.flatMap(Queue.take(replies), Schema.decodeEffect(Reply)),
      ({ requestId, values: [{ _tag }] }) => `${requestId} ${_tag}`,
    )

    const watch = (requestId: string, thread: ThreadId, headers: Record<string, string> = {}) =>
      socket.send(
        JSON.stringify({
          _tag: 'Request',
          id: requestId,
          tag: 'WatchThread',
          payload: { id: thread },
          headers: Object.entries({
            authorization: `Bearer ${Redacted.value(access)}`,
            ...headers,
          }),
        }),
      )

    yield* Effect.callback<void>((resume) => {
      socket.addEventListener('open', () => resume(Effect.void))
    })

    watch('1', id, { 'x-harness-thread-parts': '1' })

    expect(yield* next).toBe('1 Part')

    watch('2', other)

    expect(yield* next).toBe('2 Detail')

    watch('3', id)

    expect(yield* next).toBe('3 Detail')

    socket.send(JSON.stringify({ _tag: 'Ack', requestId: '1' }))

    expect(yield* next).toBe('1 Part')
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
