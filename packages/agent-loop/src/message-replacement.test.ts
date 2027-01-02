import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem, Result } from 'effect'
import type { Scope } from 'effect'

import { appendReplacement } from './message-replacement.ts'
import { openCommandSessions, pendingInput } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('thread')

type Queued = Extract<ThreadEventData, { _tag: 'InputQueued' }>

const queued = (text: string, options: Partial<Queued> = {}): Queued => ({
  _tag: 'InputQueued',
  inputId: InputId.make(text),
  text,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
  ...options,
})

const exchange = (
  text: string,
  during: ReadonlyArray<ThreadEventData> = [],
): ReadonlyArray<ThreadEventData> => {
  const runId = RunId.make(text)

  return [
    queued(text),
    { _tag: 'InputAccepted', inputId: InputId.make(text), runId },
    ...during,
    { _tag: 'RunEnded', runId },
  ]
}

const opened = (run: string, sessionId: number): ThreadEventData => ({
  _tag: 'CommandSessionOpened',
  runId: RunId.make(run),
  sessionId,
  background: {
    id: sessionId,
    name: 'Build',
    command: 'build',
    completion: 'resume',
    status: 'running',
    startedAt: 1,
    lastLine: '',
  },
})

const closed = (run: string, sessionId: number): ThreadEventData => ({
  _tag: 'CommandSessionClosed',
  runId: RunId.make(run),
  sessionId,
  reason: 'Exited',
})

const replaced = Effect.fnUntraced(function* (
  events: ReadonlyArray<ThreadEventData>,
  latest = 'second',
) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-replacement-' })

  return yield* Effect.gen(function* () {
    const store = yield* ThreadStore

    const count = (search: string) =>
      Effect.map(
        store.searchLog(thread, { search }, () => []),
        (page) => page.events.length,
      )

    yield* store.appendBatch(thread, events)

    yield* count('second')

    const result = yield* appendReplacement(
      store,
      thread,
      { inputId: InputId.make('second'), latest: InputId.make(latest) },
      queued('edited'),
    ).pipe(Effect.result)

    return {
      refused: Result.isFailure(result) ? result.failure : undefined,
      events: yield* store.read(thread),
      found: { first: yield* count('first'), second: yield* count('second') },
      waits: (yield* store.backgroundWaits(thread)).map(({ id }) => id),
    }
  }).pipe(Effect.provide(ThreadStore.sqlite(join(directory, 'threads.sqlite'))))
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test('keeps the results that earlier commands still owe and forgets waits that the removed range opened', () =>
  run(
    Effect.gen(function* () {
      const { events, waits } = yield* replaced([
        ...exchange('first', [opened('first', 1), opened('first', 2)]),
        ...exchange('second', [closed('second', 1), opened('second', 3)]),
      ])

      expect(Array.from(openCommandSessions(events).keys())).toEqual([2])
      expect(waits).toEqual([1, 2])
      expect(pendingInput(events).map(({ text }) => text)).toEqual(['edited'])
    }),
  ))

test('runs the edited message before messages that still wait, and drops reports of removed work', () =>
  run(
    Effect.gen(function* () {
      const { events } = yield* replaced([
        ...exchange('first', [opened('first', 1)]),
        ...exchange('second', [opened('second', 2)]),
        queued('later'),
        queued('removed report', {
          continuation: true,
          background: [{ id: 2, status: 'completed' }],
        }),
        queued('mixed report', {
          continuation: true,
          background: [
            { id: 1, status: 'completed' },
            { id: 2, status: 'completed' },
          ],
        }),
      ])

      expect(pendingInput(events).map(({ text, background }) => [text, background])).toEqual([
        ['edited', undefined],
        ['later', undefined],
        ['mixed report', [{ id: 1, status: 'completed' }]],
      ])

      expect(events.filter(({ _tag }) => _tag === 'InputWithdrawn')).toMatchObject([
        { inputId: 'second' },
        { inputId: 'removed report' },
      ])
    }),
  ))

test('removes a compaction of the replaced range', () =>
  run(
    Effect.gen(function* () {
      const { events } = yield* replaced([
        ...exchange('first'),
        ...exchange('second', [
          {
            _tag: 'HistoryCompacted',
            runId: RunId.make('second'),
            reason: 'Trigger',
            summary: 'Secret of the removed range.',
            excerpts: [],
            dropped: 0,
            firstKept: 4,
          },
        ]),
      ])

      expect(JSON.stringify(events)).not.toContain('Secret')
    }),
  ))

test('search finds the kept range and nothing of the removed range, before and after indexing', () =>
  run(
    Effect.gen(function* () {
      const { found } = yield* replaced([...exchange('first'), ...exchange('second')])

      expect(found).toEqual({ first: 1, second: 0 })
    }),
  ))

test('refuses an open run and a conversation that has a newer message', () =>
  run(
    Effect.gen(function* () {
      const events = [...exchange('first'), ...exchange('second')]
      const open = yield* replaced(events.slice(0, -1))
      const newer = yield* replaced([...events, ...exchange('third')])

      expect(open.refused).toMatchObject({ reason: 'RunOpen' })
      expect(newer.refused).toMatchObject({ reason: 'NewerMessage' })
      expect(newer.events.map(({ _tag }) => _tag)).not.toContain('HistoryRewound')
    }),
  ))
