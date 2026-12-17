import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadOutput } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Stream } from 'effect'

import { makeThreadOutputs, streamingText, unseenTextEvents } from './thread-outputs.ts'

const id = ThreadId.make('thread')
const runId = RunId.make('run')
const responseId = ResponseId.make('response')

const accepted = (sequence: number, inputId = InputId.make(`input-${sequence}`)): ThreadEvent => ({
  _tag: 'InputAccepted',
  inputId,
  runId,
  sequence,
  recordedAt: null,
})

const steer = {
  _tag: 'InputQueued',
  inputId: InputId.make('correction'),
  delivery: 'Interrupt',
  steerRunId: runId,
  text: 'Check the other file.',
  attachments: [],
  mentions: [],
  sequence: 2,
  recordedAt: null,
} as const

const text = (sequence: number, value: string): ThreadEvent => ({
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: { _tag: 'AssistantText', text: value },
  sequence,
  recordedAt: null,
})

const ended = (sequence: number): ThreadEvent => ({
  _tag: 'RunEnded',
  runId,
  sequence,
  recordedAt: null,
})

const label = (output: ThreadOutput) =>
  output._tag === 'TextDelta' ? output.text : output.event.sequence

const scenario = (after: number) => {
  const outputs = makeThreadOutputs()
  const saved: Array<ThreadEvent> = []
  let running = true

  const commit = (event: ThreadEvent) => {
    saved.push(event)

    outputs.observe({ _tag: 'EventAppended', threadId: id, event })
  }

  const follow = (
    events: Effect.Effect<ReadonlyArray<ThreadEvent>> = Effect.sync(() => [...saved]),
  ) =>
    Effect.gen(function* () {
      const joined = yield* Deferred.make<void>()

      const following = yield* outputs
        .follow({
          id,
          after,
          start: Deferred.succeed(joined, undefined),
          events,
          isOwned: () => running,
        })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(joined)

      return Effect.map(Fiber.join(following), (collected) => collected.map(label))
    })

  return {
    outputs,
    saved,
    commit,
    follow,
    delta: (value: string, itemIndex?: number, response = responseId) =>
      outputs.observe({
        _tag: 'TextDelta',
        threadId: id,
        runId,
        responseId: response,
        itemIndex,
        text: value,
      }),
    closeText: (itemIndex: number) =>
      outputs.observe({ _tag: 'TextClosed', threadId: id, runId, responseId, itemIndex }),
    end: () => {
      running = false

      outputs.ownershipChanged(id, false)
    },
  }
}

test('a steer discards the draft and ignores late text and closes even after the next response starts', async () => {
  const thread = scenario(1)

  const labels = await Effect.gen(function* () {
    thread.commit(accepted(1))

    thread.delta('Abandoned', 0)

    thread.commit(steer)

    const following = yield* thread.follow()

    thread.delta('Late', 0)

    thread.closeText(0)

    thread.commit(accepted(3, steer.inputId))

    thread.delta('Fresh', 0, ResponseId.make('replacement'))

    thread.delta('Stale', 0)

    thread.closeText(0)

    const rejoined = yield* thread.follow()

    thread.commit(ended(4))

    thread.end()

    return [yield* following, yield* rejoined]
  }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)

  expect(labels).toEqual([
    [2, 3, 'Fresh', 4],
    [2, 3, 'Fresh', 4],
  ])
})

test('a follower past a saved steer cannot replay the old draft while its observer catches up', async () => {
  const thread = scenario(2)

  const labels = await Effect.gen(function* () {
    thread.commit(accepted(1))

    thread.delta('Old')

    thread.saved.push(steer)

    const following = yield* thread.follow()

    thread.delta('Late')

    thread.outputs.observe({ _tag: 'EventAppended', threadId: id, event: steer })

    thread.commit(accepted(3, steer.inputId))

    thread.delta('New', 0, ResponseId.make('next'))

    thread.end()

    return yield* following
  }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)

  expect(labels).toEqual([3, 'New'])
})

test('a saved steer in an observation gap still suppresses the draft until acceptance', async () => {
  const thread = scenario(1)

  const result = await Effect.gen(function* () {
    thread.commit(accepted(1))

    thread.delta('Old')

    thread.saved.push(steer)

    thread.commit({
      _tag: 'TaskFinished',
      runId,
      toolCallId: ToolCallId.make('review'),
      sequence: 3,
      recordedAt: null,
    })

    const tail = thread.outputs.tail(id)
    const draft = streamingText(tail, 3, unseenTextEvents(tail, 3, thread.saved))
    const following = yield* thread.follow()

    thread.delta('Late')

    thread.commit(accepted(4, steer.inputId))

    thread.delta('Fresh', 0, ResponseId.make('fresh'))

    thread.end()

    return { draft, labels: yield* following }
  }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)

  expect(result).toEqual({ draft: '', labels: [2, 3, 4, 'Fresh'] })
})

test('a saved steer hides a draft on reconnect and on text-only updates before any observed event', () => {
  const thread = scenario(0)
  const history = [accepted(1), steer]
  const early = unseenTextEvents(thread.outputs.tail(id), 2, history)

  thread.delta('Old')

  const tail = thread.outputs.tail(id)

  expect(streamingText(tail, 2, early)).toBe('')
  expect(streamingText(tail, 2, unseenTextEvents(tail, 2, history))).toBe('')

  const resumed = scenario(0)

  resumed.commit(accepted(1))

  resumed.delta('In progress')

  const behind = resumed.outputs.tail(id)
  const unseen = unseenTextEvents(behind, 2, history)

  expect(streamingText(behind, 2, unseen)).toBe('')

  resumed.delta(' tail')

  expect(streamingText(resumed.outputs.tail(id), 2, unseen)).toBe('')
})

test('acceptance discards missed interruptions without a delayed queue event erasing the replacement', () => {
  const thread = scenario(0)
  const { outputs } = thread

  thread.commit(accepted(1))

  thread.delta('Interrupted')

  thread.saved.push(steer)

  thread.commit(accepted(3, steer.inputId))

  expect(streamingText(outputs.tail(id), 3, [])).toBe('')

  thread.delta('Current', 1, ResponseId.make('current'))

  outputs.observe({ _tag: 'EventAppended', threadId: id, event: steer })

  thread.closeText(0)

  expect(streamingText(outputs.tail(id), 3, [])).toBe('Current')
})

test('a late close identifies the interrupted response when it had not streamed any text', () => {
  const thread = scenario(0)

  thread.commit(accepted(1))

  thread.commit(steer)

  thread.closeText(0)

  thread.delta('Late')

  expect(streamingText(thread.outputs.tail(id), 2, [])).toBe('')

  thread.commit(accepted(3, steer.inputId))

  thread.delta('New', 0, ResponseId.make('new'))

  thread.closeText(0)

  expect(streamingText(thread.outputs.tail(id), 3, [])).toBe('New')
})

test('only a directed interrupt discards text from the matching run and thread', () => {
  const thread = scenario(0)
  const other = ThreadId.make('other')
  const { outputs } = thread

  thread.commit(accepted(1))

  thread.delta('Here')

  outputs.observe({ _tag: 'TextDelta', threadId: other, runId, responseId, text: 'There' })

  thread.commit({ ...steer, delivery: 'FollowUp' })

  const unrelated = { ...steer, sequence: 3, steerRunId: RunId.make('different') }

  thread.commit(unrelated)

  expect(streamingText(outputs.tail(id), 3, [])).toBe('Here')

  thread.commit({ ...steer, sequence: 4 })

  expect(streamingText(outputs.tail(id), 4, [])).toBe('')
  expect(streamingText(outputs.tail(other), 0, [])).toBe('There')
})

test('a late follower receives the uncommitted text once, after the events committed before it', async () => {
  const thread = scenario(1)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.commit(accepted(2))

      thread.delta('Hello ')

      thread.delta('wor')

      thread.commit(text(3, 'Hello '))

      const following = yield* thread.follow()

      thread.delta('ld')

      thread.commit(text(4, 'world'))

      thread.commit(ended(5))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([2, 3, 'wor', 'ld', 4, 5])
})

test('a late follower receives no replay while two items of the response are open', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.delta('First.', 0)

      thread.delta('Second.', 1)

      const following = yield* thread.follow()

      thread.closeText(1)

      thread.commit(text(2, 'Second.'))

      thread.closeText(0)

      thread.commit(text(3, 'First.'))

      thread.commit(ended(4))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([1, 2, 3, 4])
})

test('an event committed during a history read stays after the text that streamed before it', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      thread.commit(accepted(1))

      const following = yield* thread.follow(
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Effect.sync(() => [...thread.saved])),
        ),
      )

      yield* Deferred.await(reading)

      thread.delta('answer')

      thread.commit(text(2, 'answer'))

      yield* Deferred.succeed(release, undefined)

      thread.commit(ended(3))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([1, 'answer', 2, 3])
})

test('an event that another writer saved fills its place between observed events', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      const following = yield* thread.follow()

      thread.commit(accepted(1))

      thread.saved.push(accepted(2))

      thread.commit(ended(3))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([1, 2, 3])
})

test('a follower of an idle thread replays the events after its cursor and ends', async () => {
  const thread = scenario(1)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.commit(accepted(2))

      thread.commit(ended(3))

      thread.end()

      return yield* yield* thread.follow()
    }),
  )

  expect(labels).toEqual([2, 3])
})

const followDuringRead = (append: (thread: ReturnType<typeof scenario>) => void) => {
  const thread = scenario(0)

  return Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      thread.commit(accepted(1))

      const following = yield* thread.follow(
        Effect.suspend(() => {
          const snapshot = [...thread.saved]

          return Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(snapshot),
          )
        }),
      )

      yield* Deferred.await(reading)

      append(thread)

      thread.end()

      yield* Deferred.succeed(release, undefined)

      return yield* following
    }),
  )
}

test('a follower reads history again when ownership changes during its read', async () => {
  const labels = await followDuringRead((thread) => thread.saved.push(ended(2)))

  expect(labels).toEqual([1, 2])
})

test('a follower fills a gap when an observed append overtakes the history snapshot', async () => {
  const labels = await followDuringRead((thread) => {
    thread.saved.push(accepted(2))

    thread.commit(ended(3))
  })

  expect(labels).toEqual([1, 2, 3])
})

test('a follower fails instead of skipping an event or rereading a stalled gap forever', async () => {
  const thread = scenario(0)

  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const snapshots = [[accepted(1)], [accepted(1)]]

      const following = yield* thread.follow(
        Effect.suspend(() => {
          const snapshot = snapshots.shift()

          return snapshot ? Effect.succeed(snapshot) : Effect.die('Repeated a stalled gap read')
        }),
      )

      thread.commit(ended(3))

      thread.end()

      return yield* Effect.flip(following)
    }),
  )

  expect(error).toMatchObject({ _tag: 'WorkspaceError', reason: 'Unavailable' })
})

test('a follower that joins after execution released the thread receives no abandoned text', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.delta('partial')

      thread.end()

      return yield* yield* thread.follow()
    }),
  )

  expect(labels).toEqual([1])
})

test('keeps a live draft across its start marker and drops it at the failed attempt', () => {
  const thread = scenario(0)

  thread.delta('Working')

  const tail = thread.outputs.tail(id)

  const start: ThreadEvent = {
    _tag: 'ResponseStarted',
    runId,
    responseId,
    provider: 'Codex',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    attempt: 1,
    sequence: 1,
    recordedAt: null,
  }

  expect(streamingText(tail, 1, [start])).toBe('Working')

  expect(
    streamingText(tail, 2, [
      start,
      {
        _tag: 'ResponseFailed',
        runId,
        responseId,
        reason: 'StreamFailed',
        sequence: 2,
        recordedAt: null,
      },
    ]),
  ).toBe('')
})
