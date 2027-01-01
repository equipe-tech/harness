import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import type { reservedBoard } from './team-board.fixture.ts'
import { withTeam } from './team-board.fixture.ts'

const claimedByReviewer = Effect.fnUntraced(function* ({
  board,
  reservation,
  review,
}: Effect.Success<typeof reservedBoard>) {
  const { objective, revision } = reservation

  yield* board.mutate(review('create'), {
    objective,
    revision,
    action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
  })

  const owner = review('claim')
  const claim = yield* board.mutate(owner, { objective, revision: 3, action: { _tag: 'Claim' } })
  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  return { objective, task, attempt, runId: owner.runId }
})

test('pausing the owning run suspends the saved claim and advances the revision', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, target, store, plan } = team
      const { objective, task, attempt, runId } = yield* claimedByReviewer(team)

      yield* store.append(target, {
        _tag: 'RunPaused',
        runId,
        reason: 'RateLimited',
        message: 'Paused',
      })

      expect(yield* board.read(plan('read'), objective)).toMatchObject({
        revision: 5,
        ready: [],
        tasks: [{ id: task, state: { _tag: 'Suspended', member: target, run: runId, attempt } }],
      })
    }),
  ))

test('the next member reads the blocker resolution without bypassing new prerequisites', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, review, plan, reopen, source } = team
      const { objective, task, attempt } = yield* claimedByReviewer(team)

      yield* board.mutate(review('block'), {
        objective,
        revision: 4,
        action: { _tag: 'Block', task, attempt, reason: 'Missing package' },
      })

      const dependency = yield* board.mutate(plan('create'), {
        objective,
        revision: 5,
        action: { _tag: 'Create', title: 'Check license', expected: 'License report', needs: [] },
      })

      const prerequisite = yield* Effect.fromNullishOr(dependency.task)

      yield* board.mutate(plan('link'), {
        objective,
        revision: 6,
        action: { _tag: 'Link', task, needs: [prerequisite] },
      })

      yield* board.mutate(plan('resolve'), {
        objective,
        revision: 7,
        action: { _tag: 'Resolve', task, resolution: 'Installed package' },
      })

      const restored = yield* reopen()

      expect(yield* restored.read(review('read'), objective)).toMatchObject({
        revision: 8,
        ready: [prerequisite],
        tasks: [
          {
            id: task,
            state: { _tag: 'Open' },
            needs: [prerequisite],
            lastResolution: {
              reason: 'Missing package',
              member: source,
              resolution: 'Installed package',
            },
          },
          { id: prerequisite },
        ],
      })
    }),
  ))
