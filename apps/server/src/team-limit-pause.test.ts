import { expect, test } from 'bun:test'

import { RunId } from '@harness/contracts/ids'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { stoppedTasks } from './board-stopped-tasks.ts'
import { timed } from './room-delivery.fixture.ts'
import { reply, tagged } from './scenario.test-utils.ts'
import { limitedTeam, observes } from './team-limit.fixture.ts'
import { makeTeamLimit } from './team-limit.ts'

test('a command that ends during the pause keeps the run ready for a higher limit', () =>
  timed(
    Effect.gen(function* () {
      const { serve, source, store } = yield* limitedTeam

      const { limit, requestsOf, send, settled } = yield* serve(
        new Map([[source, [observes(90), reply('Resumed.')]]]),
      )

      yield* limit(80)

      yield* send(source, 'work')

      const [pause] = tagged(yield* settled(source, 'RunPaused'), 'RunPaused')

      yield* store.append(source, {
        _tag: 'CommandSessionClosed',
        runId: pause?.runId ?? RunId.make('missing'),
        sessionId: 7,
        reason: 'Exited',
      })

      yield* limit(95)

      yield* TestClock.adjust('1 second')

      yield* settled(source, 'RunEnded', 2)

      expect(requestsOf(source)).toBe(2)
    }),
  ))

test('a database of an earlier build stops calling the task of a paused member stopped', () =>
  timed(
    Effect.gen(function* () {
      const { opened, serve, sql } = yield* limitedTeam
      const { objective } = opened

      yield* sql`DROP VIEW board_stopped_tasks`

      yield* sql`
        CREATE VIEW board_stopped_tasks AS
        SELECT 'task' AS task, objective, 'owner' AS owner, 1 AS sequence, 'Unexpected' AS stop
        FROM team_boards
      `

      expect((yield* stoppedTasks(sql, [objective])).size).toBe(1)

      yield* serve()

      expect((yield* stoppedTasks(sql, [objective])).size).toBe(0)
    }),
  ))

test('a limit that cannot be read lets the request go out', () =>
  timed(
    Effect.gen(function* () {
      const { observe, source, sql, store } = yield* limitedTeam

      yield* observe(90)

      yield* sql`INSERT INTO board_limits SELECT objective, 80 FROM team_boards`

      const { check } = makeTeamLimit(sql, sql, store)

      const request = {
        threadId: source,
        runId: RunId.make('agent'),
        provider: 'Codex',
        model: 'stub',
        account: Effect.succeed('work'),
      } as const

      expect(yield* check(request)).toMatchObject({ percent: 80 })

      yield* sql`DROP TABLE board_limits`

      const unread = yield* Effect.forkScoped(check(request), { startImmediately: true })

      yield* TestClock.adjust('1 second')

      expect(yield* Fiber.join(unread)).toBeUndefined()
    }),
  ))
