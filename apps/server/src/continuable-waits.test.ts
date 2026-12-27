import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Queue, Stream } from 'effect'

import { continuableWaits } from './continuable-waits.ts'
import { activeWork } from './keep-awake.ts'
import { appendEvents, run, startedInput, threadProject } from './scenario.test-utils.ts'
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
        continuableWaits(database, changes),
      ).pipe(
        Stream.changes,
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
]

for (const [name, events, active] of cases) {
  test(`${name} ${active ? 'counts' : 'does not count'} as active work`, () =>
    run(
      Effect.gen(function* () {
        const { database, id } = yield* threadProject

        yield* appendEvents(database, id, events)

        const first = yield* continuableWaits(database, makeThreadChanges()).pipe(
          Stream.take(1),
          Stream.runCollect,
        )

        expect(first).toEqual([active])
      }),
    ))
}
