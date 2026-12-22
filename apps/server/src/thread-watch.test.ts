import { expect, test } from 'bun:test'

import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail, ThreadFrame } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { runTimed } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { makeThreadOutputs, unseenTextEvents } from './thread-outputs.ts'
import { watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
import { projectWork } from './timeline.ts'

const id = ThreadId.make('thread')
const runId = RunId.make('run')
const responseId = ResponseId.make('response')

const accepted: ThreadEvent = {
  _tag: 'InputAccepted',
  inputId: InputId.make('input'),
  runId,
  sequence: 1,
  recordedAt: null,
}

const completed: ThreadEvent = {
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: { _tag: 'AssistantText', text: 'Hello ' },
  sequence: 2,
  recordedAt: null,
}

const committed = (sequence: number, text: string): ThreadEvent => ({
  ...completed,
  item: { _tag: 'AssistantText', text },
  sequence,
})

const paused: ThreadEvent = {
  _tag: 'RunPaused',
  runId,
  reason: 'InvalidRequest',
  message: 'Fixture failure.',
  sequence: 2,
  recordedAt: null,
}

const fixture = (afterRead: Effect.Effect<void> = Effect.void) => {
  const changes = makeThreadChanges()
  const outputs = makeThreadOutputs()
  const events: Array<ThreadEvent> = []
  let branch: string | undefined
  let readSequence = 0
  let revisionReads = 0
  let detailReads = 0

  const readThread = Effect.sync(() => {
    detailReads++

    const detail: ThreadDetail = {
      id,
      project: '/work',
      projectName: 'work',
      title: 'Thread',
      provider: 'Codex',
      ...projectThreadStatus(events, readSequence, true),
      lastActivityAt: null,
      timeline: projectWork(events).timeline,
      model: 'fixture',
      thinking: 'low',
      speed: 'standard',
      ...(branch && { branch }),
      sequence: events.at(-1)?.sequence ?? 0,
    }

    return { detail, events: [...events], live: true }
  }).pipe(Effect.tap(afterRead))

  const reader = {
    readThread: () => readThread,
    revision: () =>
      Effect.sync(() => {
        revisionReads++

        return {
          sequence: events.at(-1)?.sequence ?? 0,
          readSequence,
          branch: null,
          model: 'fixture',
          thinking: 'low',
          speed: 'standard',
          account: null,
          archivedAt: null,
          savedTitle: null,
          projectName: null,
          pinnedAt: null,
          live: true,
          quota: undefined,
        }
      }),
  }

  return {
    watch: watchThread(reader, { changes, tail: outputs.tail }, id),
    watchPatches: watchThread(reader, { changes, tail: outputs.tail }, id, {
      metadata: true,
      patches: makeTimelineBases(),
    }),
    counts: () => [revisionReads, detailReads] as const,
    save: (event: ThreadEvent) => events.push(event),
    durable: () => changes.publish(id, 'Durable'),
    interactive: () => changes.publish(id, 'Interactive'),
    renameBranch: (name: string) => {
      branch = name

      changes.publish(id, 'Branch')
    },
    markRead: (sequence: number) => {
      readSequence = sequence

      changes.publish(id, sequence === 0 ? 'Interactive' : 'Read')
    },
    observe: (event: ThreadEvent) => {
      outputs.observe({ _tag: 'EventAppended', threadId: id, event })

      changes.publish(id, 'Durable')
    },
    release: () => outputs.ownershipChanged(id, false),
    delta: (text: string, response = responseId, itemIndex?: number) => {
      outputs.observe({
        _tag: 'TextDelta',
        threadId: id,
        runId,
        responseId: response,
        itemIndex,
        text,
      })

      changes.publish(id, 'Text')
    },
    closeText: (itemIndex: number) =>
      outputs.observe({ _tag: 'TextClosed', threadId: id, runId, responseId, itemIndex }),
  }
}

const record = Effect.fnUntraced(function* ({ watch }: Pick<ReturnType<typeof fixture>, 'watch'>) {
  const frames: Array<ThreadFrame> = []

  yield* watch.pipe(
    Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
    Effect.forkChild({ startImmediately: true }),
  )

  return frames
})

test('a patch subscriber receives one detail and then only the committed entry', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    const sent = yield* record({ watch: thread.watchPatches })

    thread.save(completed)

    thread.durable()

    yield* TestClock.adjust('250 millis')

    thread.save(committed(3, 'world'))

    thread.durable()

    yield* TestClock.adjust('250 millis')

    return sent
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { sequence: 1, timeline: [] } },
    {
      _tag: 'Patch',
      from: 1,
      thread: { sequence: 2 },
      timeline: [{ _tag: 'Entries', at: 0, remove: 0, insert: [{ sequence: 2, text: 'Hello ' }] }],
    },
    {
      _tag: 'Patch',
      from: 2,
      thread: { sequence: 3 },
      timeline: [{ _tag: 'Entries', at: 1, remove: 0, insert: [{ sequence: 3, text: 'world' }] }],
    },
  ])

  expect(frames[2]).not.toHaveProperty('thread.timeline')
})

test('acknowledging a running detail neither delays the next delta nor repeats history on the tick', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('Hi 🪴')

    const frames = yield* record(thread)

    thread.markRead(1)

    yield* TestClock.adjust('1 millis')

    thread.delta('!')

    yield* TestClock.adjust('1 millis')

    const delta = frames[1]

    yield* TestClock.adjust('2 seconds')

    return { delta, later: frames.slice(2), reads: thread.counts() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    delta: { _tag: 'Streaming', from: 5, text: '!' },
    later: [],
    reads: [2, 1],
  })
})

test('crossing the successful run end updates only metadata without rereading history', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.save({ _tag: 'RunEnded', runId, sequence: 2, recordedAt: null })

    thread.save({
      _tag: 'InputQueued',
      inputId: InputId.make('later'),
      text: 'Later',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
      sequence: 3,
      recordedAt: null,
    })

    const sent = yield* record(thread)

    thread.markRead(1)

    yield* TestClock.adjust('1 millis')

    thread.markRead(2)

    yield* TestClock.adjust('1 millis')

    thread.markRead(0)

    yield* TestClock.adjust('1 millis')

    const immediate = sent.slice(1)

    yield* TestClock.adjust('2 seconds')

    return { immediate, later: sent.slice(3), details: thread.counts()[1] }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    immediate: [
      { _tag: 'Metadata', id, sequence: 3, status: 'Idle' },
      { _tag: 'Metadata', id, sequence: 3, status: 'Done' },
    ],
    later: [],
    details: 1,
  })
})

test('a read acknowledgment cannot hide a new run saved before its observer wake', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.save({ _tag: 'RunEnded', runId, sequence: 2, recordedAt: null })

    const sent = yield* record(thread)

    thread.save({ ...accepted, runId: RunId.make('new-run'), sequence: 3 })

    thread.markRead(2)

    yield* TestClock.adjust('1 millis')

    return sent
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { status: 'Done', sequence: 2 } },
    { _tag: 'Detail', thread: { status: 'Running', sequence: 3, runId: 'new-run' } },
  ])
})

test('a branch hint refreshes the checkout at the same revision and keeps the draft', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.delta('Draft')

    const sent = yield* record(thread)

    thread.renameBranch('fix/login')

    yield* TestClock.adjust('250 millis')

    thread.delta(' update')

    yield* TestClock.adjust('1 millis')

    return sent.slice(1)
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { branch: 'fix/login', sequence: 1, streaming: 'Draft' } },
    { _tag: 'Streaming', from: 5, text: ' update' },
  ])
})

test('a command interrupts a paced durable wake and reconciles the latest draft before delivery', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()
    const frames = yield* record(thread)

    thread.save(accepted)

    thread.observe(accepted)

    yield* TestClock.adjust('1 millis')

    const before = frames.slice(1)

    thread.delta('Hello world')

    thread.save(completed)

    thread.interactive()

    yield* TestClock.adjust('1 millis')

    const immediate = frames.slice(1)

    thread.observe(completed)

    thread.save({ _tag: 'RunEnded', runId, sequence: 3, recordedAt: null })

    thread.durable()

    yield* TestClock.adjust('248 millis')

    const paced = frames.slice(2)

    yield* TestClock.adjust('2 millis')

    return { before, immediate, paced, next: frames.slice(2) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    before: [],
    immediate: [{ _tag: 'Detail', thread: { sequence: 2, streaming: 'world' } }],
    paced: [],
    next: [{ _tag: 'Detail', thread: { sequence: 3, status: 'Done' } }],
  })
})

test('cancellation overtakes a paced draft without letting the old text reappear', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    const frames = yield* record(thread)

    thread.delta('First')

    yield* TestClock.adjust('1 millis')

    thread.delta(' second')

    yield* TestClock.adjust('1 millis')

    const cancelled: ThreadEvent = { _tag: 'RunCancelled', runId, sequence: 2, recordedAt: null }

    thread.save(cancelled)

    thread.observe(cancelled)

    thread.interactive()

    yield* TestClock.adjust('1 millis')

    const immediate = frames[2]

    yield* TestClock.adjust('250 millis')

    return { first: frames[1], immediate, later: frames.slice(3) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    first: { _tag: 'Streaming', from: 0, text: 'First' },
    immediate: { _tag: 'Detail', thread: { sequence: 2, status: 'Idle' } },
    later: [],
  })

  expect(result.immediate).not.toHaveProperty('thread.streaming')
})

test('does not repeat a message saved before the observer sees the commit', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('Hello ')

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* pull

    thread.save(completed)

    thread.durable()

    const committed = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    const detail = yield* Fiber.join(committed)

    thread.delta('wor')

    const partial = yield* pull

    thread.observe(completed)

    thread.delta('ld')

    const continued = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    return [...first, ...detail, ...partial, ...(yield* Fiber.join(continued))]
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toEqual([
    { _tag: 'Detail', thread: expect.objectContaining({ sequence: 1, streaming: 'Hello ' }) },
    {
      _tag: 'Detail',
      thread: expect.objectContaining({
        sequence: 2,
        timeline: [
          { _tag: 'Message', sequence: 2, role: 'Assistant', text: 'Hello ', sentAt: null },
        ],
      }),
    },
    { _tag: 'Streaming', from: 0, text: 'wor' },
    { _tag: 'Streaming', from: 3, text: 'ld' },
  ])

  expect(frames[1]).not.toHaveProperty('thread.streaming')
})

test('keeps the open item text when a later item of the response commits first', async () => {
  const second: ThreadEvent = {
    ...completed,
    item: { _tag: 'AssistantText', text: 'Second.' },
  }

  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('First ', responseId, 0)

    thread.delta('Second.', responseId, 1)

    thread.closeText(1)

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* pull

    thread.save(second)

    thread.durable()

    const saved = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    const detail = yield* Fiber.join(saved)

    thread.observe(second)

    thread.delta('draft.', responseId, 0)

    const continued = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    return [...first, ...detail, ...(yield* Fiber.join(continued))]
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toEqual([
    {
      _tag: 'Detail',
      thread: expect.objectContaining({ sequence: 1, streaming: 'First Second.' }),
    },
    {
      _tag: 'Detail',
      thread: expect.objectContaining({
        sequence: 2,
        timeline: [
          { _tag: 'Message', sequence: 2, role: 'Assistant', text: 'Second.', sentAt: null },
        ],
        streaming: 'First ',
      }),
    },
    { _tag: 'Streaming', from: 6, text: 'draft.' },
  ])
})

test('sends the streaming text from the first changed offset when an earlier item grows', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('First ', responseId, 0)

    thread.delta('Second.', responseId, 1)

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* pull

    thread.delta('draft. ', responseId, 0)

    return [...first, ...(yield* pull)]
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toEqual([
    {
      _tag: 'Detail',
      thread: expect.objectContaining({ sequence: 1, streaming: 'First Second.' }),
    },
    { _tag: 'Streaming', from: 6, text: 'draft. Second.' },
  ])
})

test('removes only the draft whose index matches each committed item', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.closeText(0)

    thread.delta('Second draft', responseId, 1)

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* pull

    thread.save(committed(2, 'Second'))

    thread.durable()

    const saved = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    const unstreamed = yield* Fiber.join(saved)

    thread.observe(committed(2, 'Second'))

    thread.closeText(1)

    thread.save(committed(3, 'Second'))

    thread.observe(committed(3, 'Second'))

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    return [...first, ...unstreamed, ...(yield* Fiber.join(next))]
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toEqual([
    {
      _tag: 'Detail',
      thread: expect.objectContaining({ sequence: 1, streaming: 'Second draft' }),
    },
    {
      _tag: 'Detail',
      thread: expect.objectContaining({ sequence: 2, streaming: 'Second draft' }),
    },
    { _tag: 'Detail', thread: expect.objectContaining({ sequence: 3 }) },
  ])

  expect(frames[2]).not.toHaveProperty('thread.streaming')
})

test('shows the first delta when a paused run resumes without a new observed event', async () => {
  const resumed = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('Abandoned draft.')

    const pull = yield* Stream.toPull(thread.watch)

    yield* pull

    thread.save(paused)

    thread.observe(paused)

    thread.release()

    thread.delta('Resumed text.', ResponseId.make('resumed'))

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    return yield* Fiber.join(next)
  }).pipe(runTimed, Effect.runPromise)

  expect(resumed).toEqual([
    {
      _tag: 'Detail',
      thread: expect.objectContaining({ sequence: 2, streaming: 'Resumed text.' }),
    },
  ])
})

test('keeps no history when a watcher has no tail or the tail has no draft', () => {
  const outputs = makeThreadOutputs()
  const history = [accepted, completed]

  expect(unseenTextEvents(outputs.tail(id), 2, history)).toEqual([])

  outputs.observe({ _tag: 'EventAppended', threadId: id, event: accepted })

  expect(unseenTextEvents(outputs.tail(id), 2, history)).toEqual([])
})

test('omits a failed draft when a saved retry reaches the watcher before the observer', async () => {
  const frames = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.save(paused)

    thread.delta('Failed draft.')

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* pull

    thread.save({
      _tag: 'ResponseRetryScheduled',
      runId,
      responseId,
      reason: 'StreamFailed',
      attempt: 1,
      retryAt: 1000,
      sequence: 3,
      recordedAt: null,
    })

    thread.durable()

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    return [...first, ...(yield* Fiber.join(next))]
  }).pipe(runTimed, Effect.runPromise)

  expect(frames).toEqual([
    {
      _tag: 'Detail',
      thread: expect.objectContaining({ sequence: 2, streaming: 'Failed draft.' }),
    },
    { _tag: 'Detail', thread: expect.objectContaining({ sequence: 3 }) },
  ])

  expect(frames[1]).not.toHaveProperty('thread.streaming')
})

test('a watcher joining during a response sees the text so far in its first frame', async () => {
  const first = await Effect.gen(function* () {
    const thread = fixture()

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('Hello ')

    thread.delta('world')

    const pull = yield* Stream.toPull(thread.watch)

    return yield* pull
  }).pipe(runTimed, Effect.runPromise)

  expect(first).toEqual([
    { _tag: 'Detail', thread: expect.objectContaining({ sequence: 1, streaming: 'Hello world' }) },
  ])
})

test('a stalled watcher receives one coalesced frame when it resumes reading', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()
    const pull = yield* Stream.toPull(thread.watch)

    yield* pull

    for (let index = 0; index < 1000; index++) {
      thread.delta('🪴')
    }

    const burst = yield* pull
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    thread.delta(' growing')

    yield* TestClock.adjust('49 millis')

    const beforePace = next.pollUnsafe()

    yield* TestClock.adjust('1 millis')

    return { burst, beforePace, next: yield* Fiber.join(next), reads: thread.counts() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    burst: [{ _tag: 'Streaming', from: 0, text: '🪴'.repeat(1000) }],
    beforePace: undefined,
    next: [{ _tag: 'Streaming', from: 2000, text: ' growing' }],
    reads: [1, 1],
  })
})

test('an idle watcher checks the revision once per tick without sending a frame', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()
    const pull = yield* Stream.toPull(thread.watch)

    yield* pull

    const next = yield* Effect.forkChild(pull, { startImmediately: true })
    const counts = [thread.counts()]

    yield* TestClock.adjust('1999 millis')

    counts.push(thread.counts())

    yield* TestClock.adjust('1 millis')

    counts.push(thread.counts())

    yield* TestClock.adjust('2 seconds')

    counts.push(thread.counts())

    return { counts, frame: next.pollUnsafe() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    counts: [
      [1, 1],
      [1, 1],
      [2, 1],
      [3, 1],
    ],
    frame: undefined,
  })
})

test('the next tick sends a detail for a change with no hint', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture()
    const pull = yield* Stream.toPull(thread.watch)

    yield* pull

    thread.save(accepted)

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('1999 millis')

    const beforeTick = next.pollUnsafe()

    yield* TestClock.adjust('1 millis')

    return { beforeTick, updated: yield* Fiber.join(next) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    beforeTick: undefined,
    updated: [{ _tag: 'Detail', thread: expect.objectContaining({ sequence: 1 }) }],
  })
})

test('sends the third stale detail without streaming and catches up on the next wake', async () => {
  const result = await Effect.gen(function* () {
    const thread = fixture(
      Effect.sync(() => {
        const sequence = thread.counts()[1]

        if (sequence <= 3) {
          const event = { ...accepted, sequence }

          thread.save(event)

          thread.observe(event)

          if (sequence === 3) {
            thread.delta('Newer draft.')
          }
        }
      }),
    )

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('500 millis')

    const atLimit = first.pollUnsafe()?._tag

    yield* TestClock.adjust('250 millis')

    const initial = yield* Fiber.join(first)
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('2 seconds')

    return { atLimit, initial, next: next.pollUnsafe() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result.atLimit).toBe('Success')

  expect(result.initial).toEqual([
    { _tag: 'Detail', thread: expect.objectContaining({ sequence: 2 }) },
  ])

  expect(result.initial[0]).not.toHaveProperty('thread.streaming')

  expect(result.next).toEqual(
    Exit.succeed([
      {
        _tag: 'Detail',
        thread: expect.objectContaining({
          sequence: 3,
          streaming: 'Newer draft.',
        }),
      },
    ]),
  )
})

test('re-reads a detail older than the observed tail within the retry limit', async () => {
  const result = await Effect.gen(function* () {
    const reading = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const thread = fixture(
      Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
    )

    const pull = yield* Stream.toPull(thread.watch)
    const first = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* Deferred.await(reading)

    thread.save(accepted)

    thread.observe(accepted)

    thread.delta('Hello ')

    yield* Deferred.succeed(release, undefined)

    yield* TestClock.adjust('249 millis')

    const beforePace = first.pollUnsafe()

    yield* TestClock.adjust('1 millis')

    return { beforePace, first: yield* Fiber.join(first) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    beforePace: undefined,
    first: [
      { _tag: 'Detail', thread: expect.objectContaining({ sequence: 1, streaming: 'Hello ' }) },
    ],
  })
})
