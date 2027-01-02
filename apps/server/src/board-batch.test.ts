import { expect, test } from 'bun:test'

import type { BoardAction } from '@harness/contracts/board'
import { Effect } from 'effect'

import { withTeam } from './team-board.fixture.ts'

type Create = Extract<BoardAction, { _tag: 'Create' }>

const fix = { name: 'fix', title: 'Fix', expected: 'Empty files pass', needs: [] }
const guide = { name: 'guide', title: 'Guide', expected: 'The guide is current', needs: [] }
const check = { title: 'Check', expected: 'Both hold', needs: ['fix', 'guide'] }

const plan = (...tasks: Create['tasks']): Create => ({ _tag: 'Create', tasks })

test('one call saves a linked plan and gives its author the task that it takes', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan: call, source, reservation } = team
      const action = plan(check, { ...guide, claim: true }, fix)
      const receipt = yield* board.mutate(call('plan'), { action })
      const [checkId, guideId, fixId] = receipt.created ?? []
      const snapshot = yield* board.read(call('read'))

      expect(snapshot.revision).toBe(reservation.revision + 1)
      expect(snapshot.ready).toEqual([yield* Effect.fromNullishOr(fixId)])

      expect(snapshot.tasks).toMatchObject([
        { id: checkId, title: 'Check', needs: [fixId, guideId], state: { _tag: 'Open' } },
        {
          id: guideId,
          title: 'Guide',
          state: { _tag: 'Claimed', member: source, attempt: receipt.attempt },
        },
        { id: fixId, title: 'Fix', state: { _tag: 'Open' } },
      ])

      expect(yield* board.mutate(call('plan'), { action })).toEqual(receipt)
      expect(yield* board.read(call('again'))).toEqual(snapshot)
    }),
  ))

test.each([
  ['an unknown name', plan(fix, { ...check, needs: ['fix', 'guid'] }), 'InvalidDependency'],
  ['a cycle', plan(fix, { ...guide, needs: ['b'] }, { ...check, name: 'b' }), 'InvalidDependency'],
  ['a repeated name', plan(fix, { ...guide, name: 'fix' }), 'InvalidInput'],
  ['a claim that is not ready', plan(fix, guide, { ...check, claim: true }), 'NotReady'],
  ['two claims', plan({ ...fix, claim: true }, { ...guide, claim: true }), 'InvalidInput'],
])('%s leaves no task of the call on the Board', (_, action, reason) =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan: call } = team
      const before = yield* board.read(call('before'))

      expect(yield* Effect.flip(board.mutate(call('plan'), { action }))).toMatchObject({ reason })
      expect(yield* board.read(call('after'))).toEqual(before)
    }),
  ),
)
