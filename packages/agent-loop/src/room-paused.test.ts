import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { savedWatches } from './background-waits.ts'
import { agent, inputId, roomScenario, roomTarget } from './room-posts.fixture.ts'
import { savePost, savePostOfUser } from './room-posts.ts'
import { roomBudget, setRoomBudget } from './room-wakes.ts'

const b = ThreadId.make('b')
const c = ThreadId.make('c')
const runId = RunId.make('listen')

test('a paused agent broadcast preselects listeners from the indexed user posts', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* setRoomBudget(sql, roomTarget, {
        _tag: 'SetBudget',
        room,
        budget: { preset: 'autonomous', hours: 1 },
      })

      yield* TestClock.setTime(3_600_100)

      yield* savedWatches(sql).save({
        threadId: b,
        id: 7,
        runId,
        name: 'Room: Build',
        watch: {
          target: { kind: 'room', room, until: 'post' },
          startedAt: 100,
          deadline: 7_200_100,
        },
      })

      yield* store.append(b, { _tag: 'RunEnded', runId })

      const plan: Array<string> = []

      const explain: Statement.Transformer = (statement) => {
        const [query, params] = statement.compile()

        return query.trimStart().startsWith('WITH listeners AS MATERIALIZED')
          ? Effect.map(
              sql
                .unsafe<{ readonly detail: string }>('EXPLAIN QUERY PLAN ' + query, params)
                .pipe(Effect.orDie),
              (rows) => {
                plan.push(...rows.map(({ detail }) => detail))

                return statement
              },
            )
          : Effect.succeed(statement)
      }

      const post = yield* savePost(sql, agent('paused')).pipe(
        Effect.provideService(Statement.CurrentTransformer, explain),
      )

      expect(post).toMatchObject({ met: [], paused: true })
      expect(plan.some((detail) => detail.includes('room_posts_user'))).toBe(true)
    }),
  ))

test('a user broadcast still meets a post watch for free after the autonomous deadline', () =>
  roomScenario((sql, store, addressed) =>
    Effect.gen(function* () {
      const { room } = addressed

      yield* setRoomBudget(sql, roomTarget, {
        _tag: 'SetBudget',
        room,
        budget: { preset: 'autonomous', hours: 1 },
      })

      const listen = (threadId: ThreadId, until: 'post' | 'mention') =>
        savedWatches(sql).save({
          threadId,
          id: 7,
          runId,
          name: 'Room: Build',
          watch: { target: { kind: 'room', room, until }, startedAt: 100, deadline: 7_200_100 },
        })

      yield* listen(b, 'post')

      yield* listen(c, 'mention')

      yield* store.append(b, { _tag: 'RunEnded', runId })

      yield* store.append(c, { _tag: 'RunEnded', runId })

      yield* TestClock.setTime(3_600_101)

      const post = yield* savePostOfUser(sql, { ...addressed, text: 'Go', mentions: [] }, inputId)

      expect(post.met).toEqual([b])

      expect(yield* store.backgroundWaits(b)).toMatchObject([
        { watch: { outcome: { result: 'met', finishedAt: 3_600_101, room: { posts: 1 } } } },
      ])

      expect((yield* store.backgroundWaits(c))[0]?.watch).not.toHaveProperty('outcome')

      expect(yield* roomBudget(sql, room)).toEqual({
        preset: 'autonomous',
        deadline: 3_600_100,
        limit: 512,
        used: 0,
      })
    }),
  ))
