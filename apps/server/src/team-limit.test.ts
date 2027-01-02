import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomId } from '@harness/contracts/room'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { turn } from './board-expansion.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import {
  pollUntil,
  reply,
  resultOf,
  startedInput,
  tagged,
  whenReleased,
} from './scenario.test-utils.ts'
import { limitedTeam, observes, resetsAt } from './team-limit.fixture.ts'
import { resultsOf } from './team-stop.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'

const pausedAt = (percent: number) => ({
  reason: 'UsageLimitReached',
  teamLimit: { percent, account: 'work', window: 300, resetsAt },
})

test.each([
  [79, 2, 'RunEnded', 2, []],
  [80, 1, 'RunPaused', 1, [pausedAt(80)]],
] as const)(
  'a response that leaves the plan at %d%% of a limit of 80 is followed by %d requests in all',
  (used, requests, end, ends, pauses) =>
    timed(
      Effect.gen(function* () {
        const { serve, source } = yield* limitedTeam

        const { limit, requestsOf, send, settled } = yield* serve(
          new Map([[source, [observes(used), reply('Done.')]]]),
        )

        yield* limit(80)

        yield* send(source, 'work')

        const events = yield* settled(source, end, ends)

        expect(requestsOf(source)).toBe(requests)
        expect(tagged(events, 'ResponseEnded')).toHaveLength(requests)

        expect(tagged(events, 'ProviderAccountBound').map(({ account }) => account)).toEqual([
          'work',
        ])

        expect(tagged(events, 'RunPaused')).toMatchObject(pauses)
      }),
    ),
)

test('without a limit, and after the user removes it, the team uses the whole plan', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, target } = yield* limitedTeam

      const { limit, requestsOf, send, settled } = yield* serve(
        new Map([
          [source, [observes(99), reply('Done.')]],
          [target, [observes(99), reply('Done.')]],
        ]),
      )

      yield* send(source, 'free')

      yield* settled(source, 'RunEnded', 2)

      yield* limit(50)

      yield* limit(null)

      yield* send(target, 'freed')

      yield* settled(target, 'RunEnded')

      expect([requestsOf(source), requestsOf(target)]).toEqual([2, 2])
    }),
  ))

test('only the members on the account and model of the full window pause', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, target, useClaude } = yield* limitedTeam
      const max = { provider: 'Claude', account: 'max' } as const

      yield* useClaude(target)

      const { limit, requestsOf, send, settled } = yield* serve(
        new Map([
          [source, [observes(99, { account: 'spare' }), observes(90)]],
          [target, [observes(10, max), observes(98, { ...max, window: 'seven_day_opus' })]],
        ]),
      )

      yield* limit(80)

      yield* send(source, 'codex')

      yield* settled(source, 'RunPaused')

      yield* send(target, 'claude')

      yield* settled(target, 'RunEnded')

      expect([requestsOf(source), requestsOf(target)]).toEqual([2, 3])
    }),
  ))

test.each([
  ['expired', { resetsAt: 0 }],
  ['from the future', { observedAt: 5000 }],
] as const)('a reading that is %s pauses nobody', (_, options) =>
  timed(
    Effect.gen(function* () {
      const { serve, source } = yield* limitedTeam

      const { limit, requestsOf, send, settled } = yield* serve(
        new Map([[source, [observes(99, options), reply('Done.')]]]),
      )

      yield* limit(80)

      yield* send(source, 'work')

      yield* settled(source, 'RunEnded', 2)

      expect(requestsOf(source)).toBe(2)
    }),
  ),
)

test('a side chat of a member answers above the limit of the team', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, sql, target } = yield* limitedTeam

      yield* sql`UPDATE threads SET coordinator = ${source}, side_access = 'ReadOnly' WHERE id = ${target}`

      const { limit, requestsOf, send, settled } = yield* serve(
        new Map([[target, [observes(99), reply('Done.')]]]),
      )

      yield* limit(80)

      yield* send(target, 'ask')

      yield* settled(target, 'RunEnded')

      expect(requestsOf(target)).toBe(2)
    }),
  ))

const delegate = turn('delegate', 'help', { name: 'worker', task: 'Check the import.' })

test('a worker pauses at the limit of its team, and then its coordinator does', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, store } = yield* limitedTeam

      const { limit, provider, send, settled } = yield* serve(
        new Map([[source, [delegate]]]),
        observes(85),
      )

      yield* limit(80)

      yield* send(source, 'work')

      yield* settled(source, 'RunPaused')

      const worker = provider.requests.find(({ threadId }) => threadId !== source)?.threadId

      expect(provider.requests).toHaveLength(2)

      expect(tagged(yield* store.read(worker ?? source), 'RunPaused')).toMatchObject([pausedAt(80)])
    }),
  ))

test('a run that the user starts above the limit ends with its worker, and the next one pauses', () =>
  timed(
    Effect.gen(function* () {
      const { observe, pass, serve, source, store, watch } = yield* limitedTeam

      yield* observe(90)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { limit, provider, requestsOf, send, settled } = yield* serve(
            new Map([[source, [delegate, observes(91), reply('Done.')]]]),
          )

          yield* limit(80)

          yield* send(source, 'work')

          yield* settled(source, 'RunEnded', 2)

          expect(provider.requests).toHaveLength(4)
          expect(requestsOf(source)).toBe(3)
        }),
      )

      const waited = RunId.make('waited')

      yield* store.appendBatch(source, startedInput(InputId.make('wait'), waited))

      yield* watch(source, waited, 901)

      yield* store.append(source, ended(waited))

      yield* pass(source, 901)

      const next = yield* serve()

      yield* TestClock.adjust('1 second')

      yield* next.settled(source, 'RunPaused')

      expect(next.provider.requests).toEqual([])
    }),
  ))

const waiting = (id: ThreadId) => new Map([[id, [observes(90), reply('Resumed.')]]])

test('raising the limit never continues a run that the user stopped', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, store } = yield* limitedTeam
      const { limit, requestsOf, send, settled, stop } = yield* serve(waiting(source))

      yield* limit(80)

      yield* send(source, 'first')

      yield* settled(source, 'RunPaused')

      expect(resultsOf(yield* stop())[source]).toBe('Stopped')

      yield* limit(95)

      yield* TestClock.adjust('1 minute')

      expect(requestsOf(source)).toBe(1)
      expect(tagged(yield* store.read(source), 'RunCancelled')).toHaveLength(1)
    }),
  ))

test('a limit that is still reached after a change keeps the pause, and a higher one ends it', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, sql } = yield* limitedTeam
      const { limit, requestsOf, send, settled } = yield* serve(waiting(source))

      yield* limit(80)

      yield* send(source, 'work')

      yield* settled(source, 'RunPaused')

      yield* limit(85)

      yield* TestClock.adjust('1 second')

      expect(yield* sql`SELECT job FROM thread_quota_resumes`.values).toEqual([])
      expect(requestsOf(source)).toBe(1)

      yield* limit(95)

      yield* TestClock.adjust('1 second')

      yield* settled(source, 'RunEnded', 2)

      expect(requestsOf(source)).toBe(2)
    }),
  ))

const pausedTeam = Effect.gen(function* () {
  const team = yield* limitedTeam
  const { serve, source } = team

  yield* Effect.scoped(
    Effect.gen(function* () {
      const { execution, limit, send, settled } = yield* serve(waiting(source))

      yield* limit(80)

      yield* send(source, 'work')

      const events = yield* settled(source, 'RunPaused')
      const [pause] = tagged(events, 'RunPaused')

      if (!pause) {
        return yield* Effect.die('Expected a pause')
      }

      yield* whenReleased(
        execution.setQuotaResume({
          id: source,
          runId: pause.runId,
          stopSequence: pause.sequence,
          change: { _tag: 'Schedule', resetsAt },
        }),
      ).pipe(TestClock.withLive)
    }),
  )

  return team
})

test('a scheduled resume survives a restart, waits for the reset and waits again if it is full', () =>
  timed(
    Effect.gen(function* () {
      const { observe, serve, source, sql } = yield* pausedTeam
      const { requestsOf, settled } = yield* serve()

      yield* TestClock.adjust(resetsAt - 1)

      expect(requestsOf(source)).toBe(0)

      yield* observe(88, { observedAt: resetsAt - 1, resetsAt: 20_000 })

      yield* TestClock.adjust(5000)

      yield* TestClock.withLive(
        pollUntil(
          sql`SELECT json_extract(job, '$.resetsAt') FROM thread_quota_resumes`.values,
          ([job]) => job?.[0] === 20_000,
        ),
      )

      expect(requestsOf(source)).toBe(0)

      yield* TestClock.adjust(10_000)

      yield* settled(source, 'RunEnded', 2)

      expect(requestsOf(source)).toBe(1)
    }),
  ))

test('the stop of the team also ends a scheduled resume', () =>
  timed(
    Effect.gen(function* () {
      const { serve } = yield* pausedTeam
      const { limit, provider, stop } = yield* serve()

      yield* stop()

      yield* TestClock.adjust(resetsAt * 2)

      yield* limit(null)

      yield* TestClock.adjust('1 minute')

      expect(provider.requests).toEqual([])
    }),
  ))

test.each(['send', 'resume'] as const)(
  'the user can %s into a paused run before its scheduled resume',
  (action) =>
    timed(
      Effect.gen(function* () {
        const { serve, source } = yield* pausedTeam

        const server = yield* serve(new Map([[source, [observes(92), reply('Done.')]]]))

        yield* server[action](source, 'now')

        yield* server.settled(source, 'RunEnded', 2)

        expect(server.requestsOf(source)).toBe(2)

        yield* TestClock.adjust(resetsAt * 2)

        expect(server.requestsOf(source)).toBe(2)
      }),
    ),
)

test('a member that the Board wakes at the limit keeps the news for when it continues', () =>
  timed(
    Effect.gen(function* () {
      const { observe, serve, source, store, sql, target, useClaude } = yield* limitedTeam

      yield* useClaude(source)

      const create = turn('plan_board', 'create', {
        action: { _tag: 'Create', tasks: [{ title: 'Build', expected: 'Artifact', needs: [] }] },
      })

      const { execution, limit, provider, requestsOf, send, settled } = yield* serve(
        new Map([
          [target, [turn('wait_board', 'listen', { until: 'Ready' }), reply('Claimed.')]],
          [source, [create, reply('Planned.')]],
        ]),
      )

      yield* send(target, 'listen')

      yield* TestClock.withLive(
        pollUntil(
          sql`SELECT state FROM board_waits`.values,
          ([wait]) => wait?.[0] === 'Waiting' && !execution.agentBusy(target),
        ),
      )

      yield* limit(80)

      yield* observe(90)

      yield* send(source, 'plan')

      yield* settled(source, 'RunEnded', 2)

      const paused = yield* settled(target, 'RunPaused')

      expect(requestsOf(target)).toBe(1)
      expect(tagged(paused, 'RunCancelled')).toEqual([])

      yield* limit(95)

      yield* TestClock.adjust('1 second')

      yield* settled(target, 'RunEnded')

      const last = provider.requests.at(-1)

      expect(last?.threadId).toBe(target)

      expect(resultOf(last ?? provider.requestAt(0), 'listen')).toMatchObject({
        outcome: { _tag: 'Completed', content: expect.stringContaining('"cause":"Ready"') },
      })

      expect(tagged(yield* store.read(target), 'RunPaused')).toHaveLength(1)
    }),
  ))

test('the channel names the paused members without calling their tasks stopped', () =>
  timed(
    Effect.gen(function* () {
      const { project, room, group, serve, source, sql } = yield* limitedTeam

      const { limit, rooms, send, settled } = yield* serve(
        new Map([
          [
            source,
            [
              turn('plan_board', 'create', {
                action: {
                  _tag: 'Create',
                  tasks: [{ title: 'Build', expected: 'Artifact', needs: [] }],
                },
              }),
              turn('work_board', 'claim', { action: { _tag: 'Claim' } }),
              observes(90),
            ],
          ],
        ]),
      )

      yield* limit(80)

      yield* send(source, 'work')

      yield* settled(source, 'RunPaused')

      yield* TestClock.adjust('1 second')

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => rooms.summaries[0]?.board),
          (found) => found?.limit?.paused.length === 1,
        ),
      )

      expect(rooms.summaries).toMatchObject([
        {
          project,
          group,
          board: {
            room,
            attention: [],
            limit: {
              percent: 80,
              paused: [{ thread: source, percent: 80, window: 300, resetsAt }],
            },
          },
        },
      ])

      expect(yield* sql`SELECT owner FROM board_tasks`.values).toEqual([[source]])
    }),
  ))

test('a change of the limit for another group or an old Room changes nothing', () =>
  timed(
    Effect.gen(function* () {
      const { group, project, room, serve, sql } = yield* limitedTeam
      const { rooms } = yield* serve()

      const action = { _tag: 'SetLimit', room, percent: 80 } as const
      const other = yield* Effect.flip(rooms.change({ project, group: 'other', action }))

      const old = { ...action, room: RoomId.make('old') }
      const replaced = yield* Effect.flip(rooms.change({ project, group, action: old }))

      expect([other, replaced]).toMatchObject([{ reason: 'Changed' }, { reason: 'Changed' }])
      expect(yield* sql`SELECT percent FROM board_limits`.values).toEqual([])

      yield* rooms.change({ project, group, action })

      expect(yield* sql`SELECT percent FROM board_limits`.values).toEqual([[80]])
    }),
  ))
