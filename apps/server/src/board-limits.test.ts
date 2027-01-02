import { expect, test } from 'bun:test'

import type { BoardAction } from '@harness/contracts/board'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { timed } from './room-delivery.fixture.ts'
import { startedInput } from './scenario.test-utils.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'

const taskRequest: BoardAction = {
  _tag: 'Create',
  tasks: [{ title: 'Compile', expected: 'A release build', needs: [] }],
}

test('invitations spend no start, and a sender without capacity cannot consume a revision', () =>
  withTeam(({ board, plan, review, invite, reservation, sql }) =>
    Effect.gen(function* () {
      const { objective, inputId } = reservation

      expect(yield* board.invitePeer(plan('invite'), invite, false)).toMatchObject({ reservation })

      const ids = new Set([inputId])

      for (let count = 2; count <= 8; count++) {
        const next = yield* board.invitePeer(plan('invite' + count), invite, true)

        ids.add(next.reservation.inputId)
      }

      expect(ids.size).toBe(8)
      expect(yield* sql`SELECT slots FROM team_boards`.values).toEqual([[8]])

      expect(yield* Effect.flip(board.invitePeer(review('peer'), invite, true))).toMatchObject({
        reason: 'Denied',
      })

      expect(yield* Effect.flip(board.invitePeer(plan('overflow'), invite, false))).toMatchObject({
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
          action: taskRequest,
        })
      }

      const receipt = yield* board.mutate(review('own'), {
        action: { _tag: 'Claim' },
      })

      const task = yield* Effect.fromNullishOr(receipt.task)
      const attempt = yield* Effect.fromNullishOr(receipt.attempt)

      expect(
        yield* Effect.flip(
          board.mutate(review('one more'), {
            action: taskRequest,
          }),
        ),
      ).toMatchObject({ reason: 'Limit' })

      const released = yield* board.mutate(review('return'), {
        action: { _tag: 'Release', task, attempt },
      })

      expect(released.revision).toBe(35)
      expect((yield* board.read(review('read'), objective)).ready).toHaveLength(31)
    }),
  ))

test('a guarantee that starts with an opening counts as a change of the run', () =>
  withTeam(({ board, plan, sql }) =>
    Effect.gen(function* () {
      for (let change = 2; change <= 32; change++) {
        yield* board.mutate(plan('new' + change), { action: taskRequest })
      }

      const open = board.openTeam(plan('guarantee'), { criteria: 'The build passes' })

      expect(yield* Effect.flip(open)).toMatchObject({ reason: 'Limit' })
      expect(yield* sql`SELECT criteria FROM board_reviewers`).toEqual([])
      expect(yield* board.openTeam(plan('again'), {})).toMatchObject({ _tag: 'Opened' })
    }),
  ))

const refused = (reason: 'Busy' | 'Uncertain', work: string) => ({
  _tag: 'Failure',
  failure: { reason, work: [work] },
})

test('a stopped task stays claimed until its worker has a terminal receipt and leaves execution', () =>
  timed(
    Effect.gen(function* () {
      const { source, plan, store, reservation, authority, board } = yield* reservedBoard
      const worker = ThreadId.make('worker')
      const workerRun = RunId.make('compile')
      const toolCallId = ToolCallId.make('delegate')
      const { runId } = plan('claim')
      const { objective } = reservation

      const work = Effect.gen(function* () {
        yield* board.mutate(plan('build'), { action: taskRequest })

        const claim = yield* board.mutate(plan('claim'), {
          action: { _tag: 'Claim' },
        })

        const task = yield* Effect.fromNullishOr(claim.task)
        const attempt = yield* Effect.fromNullishOr(claim.attempt)

        const release = board.mutate(plan('release'), {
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

        const unconfirmed = refused(
          'Uncertain',
          'worker "worker", stopped without a confirmed result',
        )

        expect(yield* Effect.result(release)).toMatchObject(unconfirmed)

        const [queued, accepted] = startedInput(InputId.make('task:delegate'), workerRun, 'Compile')

        yield* store.append(worker, queued)

        expect(yield* Effect.result(release)).toMatchObject(refused('Busy', 'worker "worker"'))

        yield* store.append(worker, accepted)

        expect(yield* Effect.result(release)).toMatchObject(unconfirmed)

        yield* store.appendBatch(worker, [
          { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 1 },
          userStops(workerRun),
        ])

        expect(yield* Effect.result(release)).toMatchObject(
          refused('Busy', 'command 1 of worker "worker"'),
        )

        yield* store.append(worker, {
          _tag: 'CommandSessionClosed',
          runId: workerRun,
          sessionId: 1,
          reason: 'Exited',
        })

        const stopping = authority.withOwnership(worker, (owner) => owner.trackRun(release))

        expect(yield* Effect.result(stopping)).toMatchObject(refused('Busy', 'worker "worker"'))

        const retry = ToolCallId.make('retry')

        yield* store.appendBatch(source, [
          { _tag: 'TaskDelegated', runId, toolCallId: retry, worker, task: 'Try again' },
          { _tag: 'TaskFinished', runId, toolCallId: retry },
        ])

        expect(yield* Effect.result(release)).toMatchObject(unconfirmed)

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
      const { objective } = reservation

      const first = yield* board.mutate(review('build'), {
        action: taskRequest,
      })

      const task = yield* Effect.fromNullishOr(first.created?.[0])

      const next = yield* board.mutate(plan('test'), {
        action: { _tag: 'Create', tasks: [{ title: 'Test', expected: 'Report', needs: [task] }] },
      })

      const owner = review('take')
      const { runId } = owner

      const receipt = yield* board.mutate(owner, {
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

      expect(yield* Effect.flip(finish)).toMatchObject({ reason: 'Uncertain' })

      yield* store.append(worker, ended(workerRun))

      yield* finish

      expect(yield* board.read(plan('unblocked'), objective)).toMatchObject({
        revision: 6,
        ready: next.created,
      })
    }),
  ))
