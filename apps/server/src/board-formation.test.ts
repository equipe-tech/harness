import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { timed } from './room-delivery.fixture.ts'
import { createThread } from './scenario.test-utils.ts'
import { directedBoard, goal, withTeam } from './team-board.fixture.ts'

test('adding a reader without a post invalidates approval before formation', () =>
  timed(
    Effect.gen(function* () {
      const { database, project, policy, group, audience, direction, board, plan, asSource, sql } =
        yield* directedBoard

      const reader = yield* createThread(database, project)

      yield* policy.group({ action: 'add', project, group, expectedGroup: null, threads: [reader] })

      expect(yield* audience).toMatchObject({
        ...direction.audience,
        members: [...direction.audience.members, reader].sort(),
      })

      const stale = asSource(board.open(plan('open'), goal, direction))

      expect(yield* Effect.flip(stale)).toMatchObject({ reason: 'Changed' })
      expect(yield* sql`SELECT count(*) FROM board_objectives`.values).toEqual([[0]])
    }),
  ))

test('a successful formation retry binds its call ID across reopens and operation kinds', () =>
  withTeam(({ board, reopen, opened, direction, plan, target, reservation }) =>
    Effect.gen(function* () {
      const { objective, revision } = reservation
      const retry = plan('recover')

      expect(yield* board.open(retry, goal, direction)).toEqual(opened)

      const restored = yield* reopen()
      const conflict = { reason: 'Conflict' }

      const create = restored.mutate(retry, {
        objective,
        revision,
        action: { _tag: 'Create', title: 'Review', expected: 'Report', needs: [] },
      })

      expect(yield* Effect.flip(create)).toMatchObject(conflict)

      const invite = restored.invite(retry, { objective, revision, member: target })
      const different = restored.open(retry, { ...goal, goal: 'Publish' }, direction)

      expect(yield* Effect.flip(invite)).toMatchObject(conflict)
      expect(yield* Effect.flip(different)).toMatchObject(conflict)
      expect(yield* restored.open(retry, goal, direction)).toEqual(opened)

      expect(yield* restored.read(plan('read'), objective)).toMatchObject({
        revision: 2,
        tasks: [],
      })

      expect(yield* restored.audience(plan('audience'))).toMatchObject({ revision: 2 })
    }),
  ))
