import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { patchTimeline } from '@harness/contracts/timeline-patch'
import type { ThreadDetail, ThreadFrame, TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Effect, Redacted, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { access, setup } from './attachments.fixture.ts'
import { runTimed } from './scenario.test-utils.ts'
import { threadDetail } from './thread-detail.fixture.ts'
import { sendInParts } from './thread-parts.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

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

const receive = (thread: ThreadDetail, { bytesPerMillisecond, roundTrip }: Link) =>
  Effect.gen(function* () {
    const pull = yield* Stream.toPull(
      sendInParts(Stream.make<[ThreadFrame]>({ _tag: 'Detail', thread })),
    )

    const parts: Array<{ readonly frame: ThreadFrame; readonly milliseconds: number }> = []
    let held: ThreadDetail | undefined
    let incomplete = true

    while (incomplete) {
      const [frame] = yield* pull
      const milliseconds = JSON.stringify(frame).length / bytesPerMillisecond + roundTrip

      parts.push({ frame, milliseconds })

      if (frame._tag === 'Detail') {
        held = frame.thread
      } else if (frame._tag === 'Patch' && held?.sequence === frame.from) {
        held = {
          ...held,
          ...frame.thread,
          timeline: patchTimeline(held.timeline, frame.timeline) ?? [],
        }
      }

      const { sequence, timeline } = held ?? thread

      expect(sequence).toBe(thread.sequence)
      expect(timeline.slice(1)).toEqual(thread.timeline.slice(-timeline.length).slice(1))
      expect(timeline[0]?.sequence).toBe(thread.timeline.at(-timeline.length)?.sequence)

      incomplete = 'incomplete' in frame

      yield* TestClock.adjust(milliseconds)
    }

    return { parts, held }
  }).pipe(runTimed, Effect.runPromise)

const turns: ReadonlyArray<readonly [steps: number, length: number]> = Array.from(
  { length: 300 },
  (_, turn) =>
    [
      [0, 300],
      [1 + (turn % 40), 500],
      [0, 40 * (turn % 97)],
    ] as const,
).flat()

const timelines = {
  empty: timelineOf([]),
  answer: timelineOf([[0, 900]]),
  hugeAnswer: timelineOf([[0, 900_000]]),
  stepsBetweenHugeAnswers: timelineOf([
    [0, 200_000],
    [1, 0],
    [0, 200_000],
  ]),
  oneLongRun: timelineOf([
    [0, 400],
    [2000, 700],
  ]),
  manyTurns: timelineOf(turns),
}

const links = {
  local: { bytesPerMillisecond: 1_000_000, roundTrip: 1 },
  slow: { bytesPerMillisecond: 50, roundTrip: 400 },
  slowest: { bytesPerMillisecond: 6, roundTrip: 1000 },
}

test.each(Object.entries(timelines))(
  'the parts of a thread rebuild its detail and only add earlier entries: %s',
  async (_name, timeline) => {
    const workerProfiles = [{ id: ThreadId.make('reviewer'), name: 'reviewer' }]
    const thread = { ...threadDetail, sequence: 9, streaming: 'Now', workerProfiles, timeline }

    for (const link of Object.values(links)) {
      expect((await receive(thread, link)).held).toEqual(thread)
    }
  },
)

test('a slow link receives each part of a long run well before the ping timeout', async () => {
  const thread = { ...threadDetail, timeline: timelines.oneLongRun }

  for (const link of [links.slow, links.slowest]) {
    const { parts } = await receive(thread, link)

    expect(parts.length).toBeGreaterThan(5)
    expect(Math.max(...parts.map(({ milliseconds }) => milliseconds))).toBeLessThan(10_000)
  }
})

test('a fast link receives everything after the first part at once', async () => {
  const { parts } = await receive({ ...threadDetail, timeline: timelines.manyTurns }, links.local)

  expect(parts.map(({ frame }) => frame._tag)).toEqual(['Detail', 'Patch'])
})

test('a small thread and the frames after a detail pass unchanged', async () => {
  const frames: ReadonlyArray<ThreadFrame> = [
    { _tag: 'Detail', thread: { ...threadDetail, timeline: timelines.answer } },
    { _tag: 'Streaming', from: 0, text: 'x'.repeat(200_000) },
    { _tag: 'Metadata', id: threadDetail.id, sequence: 1, status: 'Done' },
  ]

  const sent = await Effect.runPromise(Stream.runCollect(sendInParts(Stream.fromIterable(frames))))

  expect(sent).toEqual([...frames])
})

test('only a client that announces parts receives a large thread in parts', () =>
  Effect.gen(function* () {
    const { url, store, id } = yield* setup()
    const authorization = `Bearer ${Redacted.value(access)}`
    const runId = RunId.make('long')

    yield* store.appendBatch(
      id,
      Array.from({ length: 40 }, (_, index) => InputId.make(`input-${index}`)).flatMap(
        (inputId) => [
          {
            _tag: 'InputQueued',
            inputId,
            text: text(4000),
            delivery: 'FollowUp',
            attachments: [],
            mentions: [],
          },
          { _tag: 'InputAccepted', inputId, runId },
        ],
      ),
    )

    const received = (count: number, headers: Record<string, string>) =>
      workspaceStream(url, (client) =>
        client.WatchThread({ id }, { headers: { authorization, ...headers } }),
      ).pipe(Stream.take(count), Stream.runCollect)

    const [whole] = yield* received(1, {})
    const [latest, earlier] = yield* received(2, { 'x-harness-thread-parts': '1' })

    expect(whole).toMatchObject({ _tag: 'Detail', thread: { timeline: { length: 40 } } })
    expect(whole).not.toHaveProperty('incomplete')
    expect(latest).toMatchObject({ _tag: 'Detail', incomplete: true })
    expect(earlier).toMatchObject({ _tag: 'Patch' })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
