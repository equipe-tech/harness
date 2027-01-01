import { expect, test } from 'bun:test'

import type { BoardAction, BoardMutation } from '@harness/contracts/board'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { timed } from './room-delivery.fixture.ts'
import { startedInput } from './scenario.test-utils.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { makeTeamBoard } from './team-board.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'

const taskRequest: BoardAction = {
  _tag: 'Create',
  title: 'Compile',
  expected: 'A release build',
  needs: [],
}

test('a retry keeps its reserved slot and the ninth invitation cannot consume a revision', () =>
  withTeam(({ board, plan, review, invite, reservation, target }) =>
    Effect.gen(function* () {
      expect(yield* board.invite(plan('invite'), invite)).toEqual(reservation)

      const { objective } = reservation
      const ids = new Set([reservation.inputId])

      for (let revision = 2; revision <= 8; revision++) {
        const accepted = yield* board.invite(plan('invite' + revision), {
          objective,
          revision,
          member: target,
        })

        ids.add(accepted.inputId)
      }

      const ninth = { objective, revision: 9, member: target }

      expect(ids.size).toBe(8)

      expect(yield* Effect.flip(board.invite(review('peer'), ninth))).toMatchObject({
        reason: 'Denied',
      })

      expect(yield* Effect.flip(board.invite(plan('overflow'), ninth))).toMatchObject({
        reason: 'Limit',
      })

      expect(yield* board.read(plan('check'), objective)).toMatchObject({ revision: 9 })
    }),
  ))

test('a member can settle its last claim without buying more mutations or starts', () =>
  withTeam(({ board, review, reservation }) =>
    Effect.gen(function* () {
      const { objective } = reservation

      for (let revision = 2; revision <= 32; revision++) {
        yield* board.mutate(review('new' + revision), {
          objective,
          revision,
          action: taskRequest,
        })
      }

      const receipt = yield* board.mutate(review('own'), {
        objective,
        revision: 33,
        action: { _tag: 'Claim' },
      })

      const task = yield* Effect.fromNullishOr(receipt.task)
      const attempt = yield* Effect.fromNullishOr(receipt.attempt)

      expect(
        yield* Effect.flip(
          board.mutate(review('one more'), {
            objective,
            revision: 34,
            action: taskRequest,
          }),
        ),
      ).toMatchObject({ reason: 'Limit' })

      const released = yield* board.mutate(review('return'), {
        objective,
        revision: 34,
        action: { _tag: 'Release', task, attempt },
      })

      expect(released.revision).toBe(35)
      expect((yield* board.read(review('read'), objective)).ready).toHaveLength(31)
    }),
  ))

test('cancellation requires a matching user decision, not a full scope or an invitation', () =>
  withTeam(({ board, plan, review, reservation, direction }) =>
    Effect.gen(function* () {
      const { objective, revision } = reservation
      const created = yield* board.mutate(plan('new'), { objective, revision, action: taskRequest })

      const task = yield* Effect.fromNullishOr(created.task)
      const approval = { ...direction, objective, task, revision: 3 }

      const cancel: BoardMutation = {
        objective,
        revision: 3,
        action: { _tag: 'Cancel', task, reason: 'Different plan' },
      }

      for (const rejected of [
        board.mutate(plan('default'), cancel),
        board.mutate(plan('old'), cancel, { ...approval, revision: 2 }),
        board.mutate(plan('unrelated'), cancel, { ...approval, inputId: InputId.make('other') }),
        board.mutate(review('pretend'), cancel, approval),
      ]) {
        expect(yield* Effect.flip(rejected)).toMatchObject({ reason: 'Denied' })
      }

      yield* board.mutate(plan('cancel'), cancel, approval)

      expect(yield* board.read(review('check'), objective)).toMatchObject({
        revision: 4,
        tasks: [{ state: { _tag: 'Cancelled', reason: 'Different plan' } }],
        ready: [],
      })
    }),
  ))

test('a stopped task stays claimed until its worker has a terminal receipt and leaves execution', () =>
  timed(
    Effect.gen(function* () {
      const { database, source, plan, store, reservation } = yield* reservedBoard
      const authority = yield* makeThreadAuthority
      const board = yield* makeTeamBoard(database, authority)
      const worker = ThreadId.make('worker')
      const workerRun = RunId.make('compile')
      const toolCallId = ToolCallId.make('delegate')
      const { runId } = plan('claim')
      const { objective, revision } = reservation

      const work = Effect.gen(function* () {
        yield* board.mutate(plan('build'), { objective, revision, action: taskRequest })

        const claim = yield* board.mutate(plan('claim'), {
          objective,
          revision: 3,
          action: { _tag: 'Claim' },
        })

        const task = yield* Effect.fromNullishOr(claim.task)
        const attempt = yield* Effect.fromNullishOr(claim.attempt)

        const release = board.mutate(plan('release'), {
          objective,
          revision: 4,
          action: { _tag: 'Release', task, attempt },
        })

        const previous = RunId.make('previous')

        yield* store.appendBatch(worker, [
          ...startedInput(InputId.make('task:old'), previous),
          ended(previous),
        ])

        yield* store.appendBatch(source, [
          { _tag: 'TaskDelegated', runId, toolCallId, worker, task: 'Compile' },
          { _tag: 'TaskFinished', runId, toolCallId },
          { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Cancelled' } },
        ])

        const busy = { _tag: 'Failure', failure: { reason: 'Busy' } }

        expect(yield* Effect.result(release)).toMatchObject(busy)

        const [queued, accepted] = startedInput(InputId.make('task:delegate'), workerRun, 'Compile')

        yield* store.append(worker, queued)

        expect(yield* Effect.result(release)).toMatchObject(busy)

        yield* store.append(worker, accepted)

        expect(yield* Effect.result(release)).toMatchObject(busy)

        yield* store.appendBatch(worker, [
          { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 1 },
          userStops(workerRun),
        ])

        expect(yield* Effect.result(release)).toMatchObject(busy)

        yield* store.append(worker, {
          _tag: 'CommandSessionClosed',
          runId: workerRun,
          sessionId: 1,
          reason: 'Exited',
        })

        const stopping = authority.withOwnership(worker, (owner) => owner.trackRun(release))

        expect(yield* Effect.result(stopping)).toMatchObject(busy)

        const retry = ToolCallId.make('retry')

        yield* store.appendBatch(source, [
          { _tag: 'TaskDelegated', runId, toolCallId: retry, worker, task: 'Try again' },
          { _tag: 'TaskFinished', runId, toolCallId: retry },
        ])

        expect(yield* Effect.result(release)).toMatchObject(busy)

        expect(yield* board.read(plan('blocked'), objective)).toMatchObject({
          revision: 4,
          ready: [],
          tasks: [{ state: { _tag: 'Claimed', attempt } }],
        })

        const inputId = InputId.make('task:retry')

        yield* store.appendBatch(worker, [
          startedInput(inputId, workerRun, 'Try again')[0],
          { _tag: 'InputWithdrawn', inputId },
        ])

        yield* release

        expect(yield* board.read(plan('released'), objective)).toMatchObject({
          revision: 5,
          ready: [task],
        })
      })

      yield* authority.withOwnership(source, (owner) => owner.trackRun(work))
    }),
  ))

test('a dependent stays blocked until both the command and delegated work settle', () =>
  withTeam(({ board, review, reservation, store, target, plan }) =>
    Effect.gen(function* () {
      const { objective, revision } = reservation

      const first = yield* board.mutate(review('build'), {
        objective,
        revision,
        action: taskRequest,
      })

      const task = yield* Effect.fromNullishOr(first.task)

      const next = yield* board.mutate(plan('test'), {
        objective,
        revision: 3,
        action: { _tag: 'Create', title: 'Test', expected: 'Report', needs: [task] },
      })

      const owner = review('take')
      const { runId } = owner

      const receipt = yield* board.mutate(owner, {
        objective,
        revision: 4,
        action: { _tag: 'Claim' },
      })

      const attempt = yield* Effect.fromNullishOr(receipt.attempt)
      const toolCallId = ToolCallId.make('delegate')
      const worker = ThreadId.make('worker')
      const workerRun = RunId.make('compile')

      yield* store.appendBatch(target, [
        { _tag: 'CommandSessionOpened', runId, sessionId: 42 },
        {
          _tag: 'TaskDelegated',
          runId,
          toolCallId,
          worker,
          task: 'Compile',
        },
      ])

      const finish = board.mutate(review('finish'), {
        objective,
        revision: 5,
        action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' },
      })

      expect(yield* Effect.flip(finish)).toMatchObject({ reason: 'Busy' })

      yield* store.appendBatch(
        worker,
        startedInput(InputId.make('task:delegate'), workerRun, 'Compile'),
      )

      yield* store.appendBatch(target, [
        { _tag: 'TaskFinished', runId, toolCallId },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome: { _tag: 'Completed', content: 'Compiled' },
        },
      ])

      expect(yield* Effect.flip(finish)).toMatchObject({ reason: 'Busy' })

      expect(yield* board.read(plan('blocked'), objective)).toMatchObject({
        revision: 5,
        ready: [],
      })

      yield* store.append(target, {
        _tag: 'CommandSessionClosed',
        runId,
        sessionId: 42,
        reason: 'Exited',
      })

      expect(yield* Effect.flip(finish)).toMatchObject({ reason: 'Busy' })

      yield* store.append(worker, ended(workerRun))

      yield* finish

      expect(yield* board.read(plan('unblocked'), objective)).toMatchObject({
        revision: 6,
        ready: [next.task],
      })
    }),
  ))
