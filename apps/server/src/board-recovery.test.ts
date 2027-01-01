import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { timed } from './room-delivery.fixture.ts'
import { startedInput } from './scenario.test-utils.ts'
import { directedBoard, goal, reservedBoard, withTeam } from './team-board.fixture.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'

test('an entire user input is not a consent receipt and must never enter the journal', () =>
  timed(
    Effect.gen(function* () {
      const { board, plan, direction, asSource, sql } = yield* directedBoard
      const accidental = { ...direction, text: 'Personal message', account: 'customer' }
      const result = yield* Effect.result(asSource(board.open(plan('form'), goal, accidental)))

      expect(yield* sql`SELECT command FROM board_operations`).toEqual([])
      expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidInput' } })
    }),
  ))

test('an interrupted formation recovers its original receipt on another call without charging it', () =>
  timed(
    Effect.gen(function* () {
      const { reopen, opened, direction, plan, asSource, sql } = yield* reservedBoard
      const { threadId, inputId, audience } = direction
      const board = yield* reopen()

      const recovery = board.open(plan('recover'), goal, { audience, inputId, threadId })

      expect(yield* asSource(recovery)).toEqual(opened)
      expect(yield* sql`SELECT count(*) FROM board_operations`.values).toEqual([[2]])

      const conflict = board.open(plan('again'), { ...goal, goal: 'Publish' }, direction)

      expect(yield* Effect.flip(asSource(conflict))).toMatchObject({ reason: 'Conflict' })
    }),
  ))

test.each(['command lost', 'run cancelled', 'run ended', 'redirected run'])(
  'a claim is suspended rather than completed or returned to the queue after %s',
  (reason) =>
    withTeam(({ board, review, plan, target, store, reservation }) =>
      Effect.gen(function* () {
        const { objective, revision } = reservation

        yield* board.mutate(review('create'), {
          objective,
          revision,
          action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
        })

        const owner = review('claim')
        const { runId } = owner

        const receipt = yield* board.mutate(owner, {
          objective,
          revision: 3,
          action: { _tag: 'Claim' },
        })

        const task = yield* Effect.fromNullishOr(receipt.task)
        const attempt = yield* Effect.fromNullishOr(receipt.attempt)

        if (reason === 'command lost') {
          yield* store.appendBatch(target, [
            { _tag: 'CommandSessionOpened', sessionId: 10, runId },
            { _tag: 'CommandSessionClosed', sessionId: 10, runId, reason: 'Lost' },
          ])
        } else if (reason === 'redirected run') {
          yield* store.appendBatch(
            target,
            startedInput(InputId.make('redirect'), runId, 'Switch to a private request'),
          )
        } else {
          yield* store.append(target, reason === 'run ended' ? ended(runId) : userStops(runId))
        }

        const outcome = yield* Effect.result(
          board.mutate(review('finish'), {
            objective,
            revision: 4,
            action: { _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Output' },
          }),
        )

        expect(yield* board.read(plan('read'), objective)).toMatchObject({
          revision: 5,
          ready: [],
          tasks: [{ id: task, state: { _tag: 'Suspended', member: target, attempt, run: runId } }],
        })

        expect(outcome).toMatchObject({ _tag: 'Failure' })
      }),
    ),
)

test('a peer can settle existing work but cannot take new work after the origin leaves', () =>
  withTeam(({ board, source, review, policy, project, reservation }) =>
    Effect.gen(function* () {
      const { objective, revision } = reservation

      const created = yield* board.mutate(review('create'), {
        objective,
        revision,
        action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
      })

      const taken = yield* board.mutate(review('claim'), {
        objective,
        revision: created.revision,
        action: { _tag: 'Claim' },
      })

      const task = yield* Effect.fromNullishOr(taken.task)
      const attempt = yield* Effect.fromNullishOr(taken.attempt)

      yield* policy.group({ action: 'remove', project, threads: [source] })

      const paused = yield* board.read(review('refresh'), objective)

      expect(paused).toMatchObject({ revision: 5, paused: true, ready: [] })

      const release = board.mutate(review('release'), {
        objective,
        revision: 5,
        action: { _tag: 'Release', task, attempt },
      })

      expect(yield* release).toMatchObject({ revision: 6, task })
      expect(yield* release).toMatchObject({ revision: 6, task })

      const more = board.mutate(review('more'), {
        objective,
        revision: 6,
        action: { _tag: 'Claim' },
      })

      expect(yield* Effect.flip(more)).toMatchObject({ reason: 'Denied' })

      expect(yield* board.read(review('check'), objective)).toMatchObject({
        revision: 6,
        paused: true,
        ready: [],
        tasks: [{ state: { _tag: 'Open' } }],
      })
    }),
  ))
