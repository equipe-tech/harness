import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { activeWork, continuableWaits } from './continuable-waits.ts'
import { appendEvents, run, runTimed, startedInput, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'

const origin = RunId.make('origin')
const later = RunId.make('later')
const deploy = 900_001

const opened = (completion: 'resume' | 'notify'): ThreadEventData => ({
  _tag: 'CommandSessionOpened',
  runId: origin,
  sessionId: deploy,
  background: {
    id: deploy,
    name: 'Deploy',
    command: 'true',
    completion,
    status: 'running',
    startedAt: 1,
    lastLine: '',
  },
})

const waiting = (completion: 'resume' | 'notify'): ReadonlyArray<ThreadEventData> => [
  ...startedInput(InputId.make('first'), origin),
  opened(completion),
  { _tag: 'RunEnded', runId: origin },
]

test('a wait keeps the work active after its run until the command is stopped', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const changes = makeThreadChanges()
      const seen = yield* Queue.unbounded<boolean>()

      yield* activeWork(
        Stream.concat(Stream.make(false), Stream.never),
        continuableWaits(database),
        changes,
      ).pipe(
        Stream.runForEach((active) => Queue.offer(seen, active)),
        Effect.forkScoped,
      )

      expect(yield* Queue.take(seen)).toBe(false)

      yield* appendEvents(database, id, waiting('resume'))

      changes.publish(id, 'Durable')

      expect(yield* Queue.take(seen)).toBe(true)

      yield* appendEvents(database, id, [
        { _tag: 'CommandSessionClosed', sessionId: deploy, runId: origin, reason: 'Lost' },
      ])

      changes.publish(id, 'Durable')

      expect(yield* Queue.take(seen)).toBe(false)
    }),
  ))

const queued = (inputId: string): Extract<ThreadEventData, { _tag: 'InputQueued' }> => ({
  _tag: 'InputQueued',
  inputId: InputId.make(inputId),
  text: 'Next.',
  delivery: 'FollowUp',
  mentions: [],
  attachments: [],
})

const cases: ReadonlyArray<
  readonly [name: string, events: ReadonlyArray<ThreadEventData>, active: boolean]
> = [
  ['a saved wait after a restart', waiting('resume'), true],
  ['a command that only notifies', waiting('notify'), false],
  [
    'a wait behind a failed run',
    [
      ...waiting('resume'),
      ...startedInput(InputId.make('later'), later),
      {
        _tag: 'RunEnded',
        runId: later,
        failure: { reason: 'ThreadStoreFailed', message: 'failed' },
      },
    ],
    false,
  ],
  ['a wait behind queued user input', [...waiting('resume'), queued('next')], false],
  [
    'a queued follow-up of the wait beside user input',
    [
      ...waiting('resume'),
      queued('next'),
      { ...queued('follow-up'), background: [{ id: deploy, status: 'completed' }] },
    ],
    true,
  ],
  [
    'a wait after the queued input was withdrawn',
    [
      ...waiting('resume'),
      queued('next'),
      { _tag: 'InputWithdrawn', inputId: InputId.make('next') },
    ],
    true,
  ],
]

for (const [name, events, active] of cases) {
  test(`${name} ${active ? 'counts' : 'does not count'} as active work`, () =>
    run(
      Effect.gen(function* () {
        const { database, id } = yield* threadProject

        yield* appendEvents(database, id, events)

        expect(yield* continuableWaits(database)).toBe(active)
      }),
    ))
}

test('a saved wait of an archived thread does not count as active work', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* appendEvents(database, id, waiting('resume'))

      using external = new Database(database)

      external.run('UPDATE threads SET archived_at = 5 WHERE id = ?', [id])

      expect(yield* continuableWaits(database)).toBe(false)
    }),
  ))

test('a malformed last event only excludes the wait of its own thread', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* appendEvents(database, id, waiting('resume'))

      using external = new Database(database)

      external.run(
        "INSERT INTO thread_events (thread_id, sequence, payload) SELECT thread_id, MAX(sequence) + 1, '{' FROM thread_events WHERE thread_id = ?",
        [id],
      )

      expect(yield* continuableWaits(database)).toBe(false)
    }),
  ))

test('rechecks each minute without a notice and keeps the last answer when a read fails', async () => {
  const seen = await Effect.gen(function* () {
    const started = yield* Queue.unbounded<number>()
    const gate = yield* Deferred.make<boolean>()
    const answers = yield* Queue.unbounded<boolean>()
    const seen: Array<boolean> = []
    let reads = 0

    const results = [Effect.succeed(true), Effect.fail('unavailable'), Deferred.await(gate)]

    const read = Effect.suspend(() => {
      const result = results[reads] ?? Effect.never

      reads++

      return Effect.andThen(Queue.offer(started, reads), result)
    })

    yield* activeWork(
      Stream.concat(Stream.make(false), Stream.never),
      read,
      makeThreadChanges(),
    ).pipe(
      Stream.runForEach((active) => {
        seen.push(active)

        return Queue.offer(answers, active)
      }),
      Effect.forkScoped,
    )

    yield* Queue.take(answers)

    yield* Queue.take(started)

    yield* TestClock.adjust('1 minute')

    yield* Queue.take(started)

    yield* TestClock.adjust('1 minute')

    yield* Queue.take(started)

    expect(seen).toEqual([true])

    yield* Deferred.succeed(gate, false)

    yield* Queue.take(answers)

    return seen
  }).pipe(runTimed, Effect.runPromise)

  expect(seen).toEqual([true, false])
})
