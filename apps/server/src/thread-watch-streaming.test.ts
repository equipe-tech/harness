import { expect, test } from 'bun:test'

import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadFrame } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { runTimed, startedInput } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { threadDetail, threadRevision } from './thread-detail.fixture.ts'
import { executionObserver, makeThreadOutputs } from './thread-outputs.ts'
import { watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'

const { id } = threadDetail
const runId = RunId.make('run')
const inputId = InputId.make('input')
const responseId = ResponseId.make('response')

const submit = Effect.fnUntraced(function* (
  timing: 'Observed' | 'OlderTail' | 'RetryDuringDetail',
) {
  const changes = makeThreadChanges()
  const outputs = makeThreadOutputs()

  const observer = executionObserver(
    outputs,
    changes,
    new Map(),
    () => {},
    () => {},
    () => {},
  )

  const reading = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const captured = yield* Deferred.make<void>()
  const deliver = yield* Deferred.make<void>()
  const history: Array<ThreadEvent> = []
  const frames: Array<ThreadFrame> = []
  const reads: Array<string> = []
  let live = true

  const append = (event: ThreadEvent) => {
    history.push(event)

    observer.observe({ _tag: 'EventAppended', threadId: id, event })
  }

  const saveRetry = () => {
    history.push({
      _tag: 'ResponseRetryScheduled',
      runId,
      responseId,
      reason: 'StreamFailed',
      attempt: 1,
      retryAt: 1000,
      sequence: 4,
      recordedAt: null,
    })

    changes.publish(id, 'Durable')
  }

  const reader = {
    revision: () =>
      Effect.gen(function* () {
        const sequence = history.length

        reads.push(`revision ${sequence}`)

        if (sequence === 1) {
          yield* Deferred.succeed(reading, undefined)

          yield* Deferred.await(resume)
        }

        return { ...threadRevision, sequence, live }
      }),
    readThread: () =>
      Effect.gen(function* () {
        const events = history.slice()

        reads.push(`detail ${events.length}`)

        if (timing === 'RetryDuringDetail' && events.length === 3) {
          yield* Deferred.succeed(captured, undefined)

          yield* Deferred.await(deliver)
        }

        const detail = {
          ...threadDetail,
          ...projectThreadStatus(events, 0, live),
          sequence: events.length,
        }

        return { detail, events, live }
      }),
  }

  yield* watchThread(reader, { changes, tail: outputs.tail }, id, {
    metadata: true,
    patches: makeTimelineBases(),
  }).pipe(
    Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
    Effect.forkChild({ startImmediately: true }),
  )

  const [queued, accepted] = startedInput(inputId, runId)

  append({ ...queued, sequence: 1, recordedAt: null })

  changes.publish(id, 'Interactive')

  yield* Deferred.await(reading)

  append({ ...accepted, sequence: 2, recordedAt: null })

  const bound: ThreadEvent = {
    _tag: 'ProviderAccountBound',
    runId,
    account: 'local',
    sequence: 3,
    recordedAt: null,
  }

  if (timing === 'OlderTail') {
    history.push(bound)

    changes.publish(id, 'Durable')
  } else {
    append(bound)
  }

  yield* Deferred.succeed(resume, undefined)

  if (timing === 'RetryDuringDetail') {
    yield* Deferred.await(captured)

    saveRetry()

    yield* Deferred.succeed(deliver, undefined)
  }

  yield* TestClock.adjust(0)

  const delta = (text: string, run = runId) =>
    observer.observe({ _tag: 'TextDelta', threadId: id, runId: run, responseId, text })

  const release = () => {
    live = false

    observer.ownershipChanged(id)
  }

  return { frames, reads, append, delta, saveRetry, release }
})

const submitted = submit('Observed')

test('a draft streams past wakes covered by the detail without postponing the revision check', async () => {
  const result = await Effect.gen(function* () {
    const { frames, reads, delta } = yield* submitted

    delta('Hello')

    yield* TestClock.adjust(0)

    const first = frames.slice()

    delta('!')

    yield* TestClock.adjust('49 millis')

    const paced = frames.slice(3)

    yield* TestClock.adjust('1 millis')

    const second = frames.slice(3)

    yield* TestClock.adjust('160 millis')

    delta(' More')

    yield* TestClock.adjust('39 millis')

    const before = reads.slice()

    delta('.')

    yield* TestClock.adjust('1 millis')

    return { first, paced, second, before, reads, checked: frames.slice(4) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    first: [
      { _tag: 'Detail', thread: { sequence: 0 } },
      { _tag: 'Patch', from: 0, thread: { sequence: 3, status: 'Running' } },
      { _tag: 'Streaming', from: 0, text: 'Hello' },
    ],
    paced: [],
    second: [{ _tag: 'Streaming', from: 5, text: '!' }],
    before: ['revision 0', 'detail 0', 'revision 1', 'detail 3'],
    reads: ['revision 0', 'detail 0', 'revision 1', 'detail 3', 'revision 3', 'detail 3'],
    checked: [
      { _tag: 'Streaming', from: 6, text: ' More' },
      { _tag: 'Patch', from: 3, thread: { sequence: 3, streaming: 'Hello! More.' } },
    ],
  })
})

test('a revision check wins a tie with the next draft frame', async () => {
  const result = await Effect.gen(function* () {
    const { frames, delta } = yield* submitted

    yield* TestClock.adjust('200 millis')

    delta('Hello')

    yield* TestClock.adjust('49 millis')

    delta('!')

    yield* TestClock.adjust(0)

    const before = frames.slice(2)

    yield* TestClock.adjust('1 millis')

    return { before, next: frames.slice(3) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    before: [{ _tag: 'Streaming', from: 0, text: 'Hello' }],
    next: [{ _tag: 'Patch', from: 3, thread: { sequence: 3, streaming: 'Hello!' } }],
  })
})

test('a text wake with an unchanged draft keeps the scheduled revision check', async () => {
  const result = await Effect.gen(function* () {
    const { frames, delta } = yield* submitted

    delta('Hello')

    yield* TestClock.adjust(0)

    delta('')

    yield* TestClock.adjust('249 millis')

    const before = frames.slice(2)

    yield* TestClock.adjust('1 millis')

    return { before, next: frames.slice(3) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    before: [{ _tag: 'Streaming', from: 0, text: 'Hello' }],
    next: [{ _tag: 'Patch', from: 3, thread: { sequence: 3, streaming: 'Hello' } }],
  })
})

const recheckDraft = (timing: 'OlderTail' | 'RetryDuringDetail') =>
  Effect.gen(function* () {
    const { frames, delta } = yield* submit(timing)

    delta('Draft')

    yield* TestClock.adjust('249 millis')

    const before = frames.slice(2)

    yield* TestClock.adjust('1 millis')

    return { before, next: frames.slice(2) }
  }).pipe(runTimed, Effect.runPromise)

test('a draft from the same run but an older observed sequence waits for the recheck', async () => {
  expect(await recheckDraft('OlderTail')).toMatchObject({
    before: [],
    next: [{ _tag: 'Patch', from: 3, thread: { sequence: 3, streaming: 'Draft' } }],
  })
})

test('a retry committed during the detail read blocks the discarded draft', async () => {
  const result = await recheckDraft('RetryDuringDetail')

  expect(result).toMatchObject({
    before: [],
    next: [{ _tag: 'Patch', from: 3, thread: { sequence: 4 } }],
  })

  expect(result.next[0]).not.toHaveProperty('thread.streaming')
})

test('a newer commit blocks the draft even before the observer sees the retry', async () => {
  const result = await Effect.gen(function* () {
    const { frames, saveRetry, delta } = yield* submitted

    delta('First')

    yield* TestClock.adjust(0)

    delta(' discarded')

    saveRetry()

    yield* TestClock.adjust('250 millis')

    return frames.slice(2)
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject([
    { _tag: 'Streaming', from: 0, text: 'First' },
    { _tag: 'Patch', from: 3, thread: { sequence: 4 } },
  ])

  expect(result[1]).not.toHaveProperty('thread.streaming')
})

test('releasing a running thread delivers its result without a second paced read', async () => {
  const result = await Effect.gen(function* () {
    const { frames, append, release, reads, delta } = yield* submitted

    delta('Late', RunId.make('previous'))

    yield* TestClock.adjust(0)

    append({ _tag: 'RunEnded', runId, sequence: 4, recordedAt: null })

    yield* TestClock.adjust(0)

    const before = frames.slice(2)

    release()

    yield* TestClock.adjust(0)

    const settled = frames.slice(2)

    yield* TestClock.adjust('250 millis')

    return { before, settled, later: frames.slice(3), reads: reads.slice(4) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    before: [],
    settled: [{ _tag: 'Patch', from: 3, thread: { sequence: 4, status: 'Done' } }],
    later: [],
    reads: ['revision 4', 'detail 4'],
  })
})

test('releasing a paused run keeps the paced failure check and clears its draft', async () => {
  const result = await Effect.gen(function* () {
    const { frames, append, release, delta } = yield* submitted

    delta('Draft')

    yield* TestClock.adjust(0)

    append({
      _tag: 'RunPaused',
      runId,
      reason: 'InvalidRequest',
      message: 'Rejected',
      sequence: 4,
      recordedAt: null,
    })

    release()

    yield* TestClock.adjust(0)

    const before = frames.slice(2)

    yield* TestClock.adjust('250 millis')

    return { before, next: frames.slice(3) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toMatchObject({
    before: [{ _tag: 'Streaming', from: 0, text: 'Draft' }],
    next: [{ _tag: 'Patch', from: 3, thread: { sequence: 4, status: 'Failed' } }],
  })

  expect(result.next[0]).not.toHaveProperty('thread.streaming')
})
