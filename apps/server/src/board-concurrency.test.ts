import { expect, test } from 'bun:test'

import type { BoardAction, BoardDraft } from '@harness/contracts/board'
import { Effect } from 'effect'

import { withTeam } from './team-board.fixture.ts'
import type { reservedBoard } from './team-board.fixture.ts'

type Team = Effect.Success<typeof reservedBoard>

const draft = (title: string): BoardDraft => ({ title, expected: title + ' works', needs: [] })

const created = Effect.fnUntraced(function* (
  { board, plan }: Team,
  ...tasks: readonly [BoardDraft, ...Array<BoardDraft>]
) {
  const receipt = yield* board.mutate(plan('create'), { action: { _tag: 'Create', tasks } })
  const [first, second = first] = receipt.created ?? []

  return {
    first: yield* Effect.fromNullishOr(first),
    second: yield* Effect.fromNullishOr(second),
    attempt: receipt.attempt,
  }
})

const result = { result: 'Done', evidence: 'The check passed' }

test('a member finishes its task while another one takes and edits a different task', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, review } = team

      const { first, second, attempt } = yield* created(
        team,
        { ...draft('Fix'), claim: true },
        draft('Guide'),
      )

      const held = yield* Effect.fromNullishOr(attempt)
      const finish: BoardAction = { _tag: 'Complete', task: first, attempt: held, ...result }

      const edit: BoardAction = {
        _tag: 'Edit',
        task: second,
        version: 1,
        expected: 'Covers the new rule',
        reason: 'The rule changed',
      }

      yield* Effect.all(
        [
          board.mutate(plan('finish'), { action: finish }),
          board.mutate(review('claim'), { action: { _tag: 'Claim', task: second } }),
          board.mutate(review('edit'), { action: edit }),
        ],
        { concurrency: 3 },
      )

      expect((yield* board.read(plan('read'))).tasks).toMatchObject([
        { id: first, state: { _tag: 'Completed', member: plan('read').threadId } },
        {
          id: second,
          version: 2,
          expected: 'Covers the new rule',
          state: { _tag: 'Claimed', member: review('read').threadId },
        },
      ])
    }),
  ))

test.each(['Edit', 'Cancel'] as const)(
  '%s never overwrites a change that its author did not read',
  (_tag) =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { board, plan, review } = team
        const { first: task } = yield* created(team, draft('Fix'))
        const reason = 'Found a new rule'

        yield* board.mutate(review('first'), {
          action: { _tag: 'Edit', task, version: 1, expected: 'Empty files pass', reason },
        })

        const late = (name: string, version: number) =>
          board.mutate(plan(name), {
            action:
              _tag === 'Edit'
                ? { _tag, task, version, title: 'Fix import', reason }
                : { _tag, task, version, reason },
          })

        expect(yield* Effect.flip(late('late', 1))).toMatchObject({
          reason: 'Changed',
          task: { id: task, version: 2, title: 'Fix', expected: 'Empty files pass' },
        })

        expect(yield* late('read', 2)).toMatchObject({ task })

        expect((yield* board.read(plan('read'))).tasks).toMatchObject([
          { expected: 'Empty files pass' },
        ])
      }),
    ),
)

test('a resolution clears only the blocker that its author read', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, review } = team

      const { first: task, attempt: taken } = yield* created(team, {
        ...draft('Fix'),
        claim: true,
      })

      const attempt = yield* Effect.fromNullishOr(taken)

      const resolve = (name: string) =>
        board.mutate(review(name), {
          action: { _tag: 'Resolve', task, attempt, resolution: 'Access granted' },
        })

      yield* board.mutate(plan('block'), {
        action: { _tag: 'Block', task, attempt, reason: 'No access' },
      })

      yield* resolve('resolve')

      const again = yield* board.mutate(plan('again'), { action: { _tag: 'Claim', task } })
      const current = yield* Effect.fromNullishOr(again.attempt)

      yield* board.mutate(plan('later'), {
        action: { _tag: 'Block', task, attempt: current, reason: 'The disk is full' },
      })

      expect(yield* Effect.flip(resolve('stale'))).toMatchObject({
        reason: 'Changed',
        task: { state: { _tag: 'Blocked', reason: 'The disk is full', attempt: current } },
      })
    }),
  ))

test('two plans that together make a cycle cannot both be saved', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, review } = team
      const { first, second } = yield* created(team, draft('Fix'), draft('Guide'))
      const reason = 'In order'

      const edit = (task: typeof first, need: typeof first): BoardAction => ({
        _tag: 'Edit',
        task,
        version: 1,
        needs: [need],
        reason,
      })

      const [refused, saved] = yield* Effect.partition(
        [
          board.mutate(plan('one'), { action: edit(first, second) }),
          board.mutate(review('two'), { action: edit(second, first) }),
        ],
        (change) => change,
        { concurrency: 2 },
      ).pipe(Effect.map(([saves, failures]) => [failures, saves] as const))

      expect(saved).toHaveLength(1)
      expect(refused).toMatchObject([{ reason: 'InvalidDependency' }])
    }),
  ))
