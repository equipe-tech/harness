import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { startedInput } from './scenario.test-utils.ts'
import type { reservedBoard } from './team-board.fixture.ts'
import { withTeam } from './team-board.fixture.ts'
import { peer, sent, systemStops, userStops } from './thread-requests.events.fixture.ts'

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

const pausedRun = (runId: RunId) =>
  ({ _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' }) as const

test.each([
  { stop: 'pausing', event: pausedRun, state: 'Claimed', revision: 4 },
  { stop: 'cancelling', event: userStops, state: 'Suspended', revision: 5 },
])(
  '$stop the owning run leaves its task $state, held and listed as stopped',
  ({ event, state, revision }) =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { board, target, store, plan } = team
        const { objective, task, attempt, runId } = yield* claimedByReviewer(team)

        expect(yield* board.read(plan('before'), objective)).toMatchObject({ stopped: [] })

        yield* store.append(target, event(runId))

        expect(yield* board.read(plan('read'), objective)).toMatchObject({
          revision,
          ready: [],
          stopped: [task],
          tasks: [{ id: task, state: { _tag: state, member: target, run: runId, attempt } }],
        })
      }),
    ),
)

test('an invited run loses the Board once its access is revoked', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, target, sql, review } = team

      yield* claimedByReviewer(team)

      yield* sql`UPDATE board_runs SET revoked=1 WHERE thread_id=${target}`

      expect(yield* Effect.flip(board.read(review('read')))).toMatchObject({ reason: 'Denied' })
    }),
  ))

test('an open request does not hide that the user stopped the owner', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, target, store, plan } = team
      const { task, runId } = yield* claimedByReviewer(team)

      yield* store.appendBatch(target, [sent(runId, peer, 'question'), userStops(runId)])

      expect(yield* board.read(plan('read'))).toMatchObject({ stopped: [task] })
    }),
  ))

test('a task whose owner was deleted is listed as stopped', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, target, sql, plan } = team
      const { task } = yield* claimedByReviewer(team)

      yield* sql`DELETE FROM threads WHERE id=${target}`

      expect(yield* board.read(plan('read'))).toMatchObject({ stopped: [task] })
    }),
  ))

test('only a stop of the user keeps colleagues from waking a member', () =>
  withTeam(({ board, target, store, review }) =>
    Effect.gen(function* () {
      const { runId } = review('run')
      const check = board.checkMemberStopped(target)

      yield* store.append(target, systemStops(runId))

      yield* check

      const next = RunId.make('next')

      yield* store.appendBatch(target, [...startedInput(InputId.make('dm'), next), userStops(next)])

      expect(yield* Effect.flip(check)).toMatchObject({ reason: 'Stopped' })

      const inputId = InputId.make('continue')

      yield* store.append(target, {
        _tag: 'InputQueued',
        inputId,
        text: '',
        continuation: true,
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      })

      yield* check
    }),
  ))

test('a member that left with a task can claim one on the Board of its next group', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, target, store, policy, project, review } = team
      const runId = RunId.make('solo')
      const call = (name: string) => ({ ...review(name), runId })

      yield* claimedByReviewer(team)

      yield* policy.group({ action: 'remove', project, threads: [target] })

      yield* store.appendBatch(target, startedInput(InputId.make('solo'), runId))

      const opened = yield* board.openTeam(call('open'), {})

      expect(opened).toMatchObject({ _tag: 'Opened' })

      const create = { _tag: 'Create', title: 'Draft', expected: 'Text', needs: [] }

      yield* board.planning(call('create'), { revision: 1, action: create })

      const claim = board.planning(call('claim'), { revision: 2, action: { _tag: 'Claim' } }, true)

      expect(yield* claim).toMatchObject({ attempt: expect.any(String) })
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

      yield* board.mutate(plan('edit'), {
        objective,
        revision: 6,
        action: { _tag: 'Edit', task, needs: [prerequisite], reason: 'Check the license first' },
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
