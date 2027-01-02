import { expect, test } from 'bun:test'

import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import type { BoardError } from '@harness/contracts/board'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { timed } from './room-delivery.fixture.ts'
import { tagged } from './scenario.test-utils.ts'
import { privateReference, reservedBoard, startBoard, withTeam } from './team-board.fixture.ts'
import { sent } from './thread-requests.events.fixture.ts'
import { projectPair } from './thread-requests.fixture.ts'

const boardError = (reason: BoardError['reason']) => ({ _tag: 'BoardError', reason })

const fix = (title = 'Fix import') =>
  ({
    action: { _tag: 'Create', tasks: [{ title, expected: 'Build passes', needs: [] }] },
  }) as const

test('a solo run opens a room for its own thread, with no agent allowed yet', () =>
  timed(
    Effect.gen(function* () {
      const pair = yield* projectPair
      const { board, plan, asSource } = yield* startBoard(pair)

      const sql = Context.get(
        yield* Layer.build(threadDatabaseWriter(pair.database)),
        SqlClient.SqlClient,
      )

      expect(yield* asSource(board.openTeam(plan('open'), {}))).toMatchObject({
        _tag: 'Opened',
        receipt: { revision: 1 },
      })

      expect(yield* sql`SELECT thread_id FROM room_members`.values).toEqual([[pair.source]])
      expect(yield* sql`SELECT slots FROM team_boards`.values).toEqual([[0]])
    }),
  ))

test('reopening replays exact receipts without redelivery or publishing the private input', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { board, reopen, opened, invite, reservation, asSource, plan } = team
      const { objective, revision } = reservation
      const receipt = yield* asSource(board.mutate(plan('create'), fix()))
      const task = yield* Effect.fromNullishOr(receipt.created?.[0])
      const resumed = yield* reopen()

      expect(opened).toEqual({ objective, revision: 1 })
      expect(revision).toBe(2)

      expect(yield* asSource(resumed.invitePeer(plan('invite'), invite, false))).toMatchObject({
        reservation,
      })

      expect(yield* asSource(resumed.mutate(plan('create'), fix()))).toEqual(receipt)

      const conflict = asSource(resumed.mutate(plan('create'), fix('Different task')))

      expect(yield* Effect.flip(conflict)).toMatchObject(boardError('Conflict'))

      expect(tagged(yield* team.store.read(team.target), 'InputQueued')).toEqual([])

      yield* team.accept()

      const snapshot = yield* team.asTarget(resumed.read(team.review('read'), objective))

      expect(snapshot).toMatchObject({
        objective,
        revision: 3,
        origin: team.source,
        tasks: [{ id: task, title: 'Fix import', author: team.source }],
        ready: [task],
      })

      expect(JSON.stringify(snapshot)).not.toContain(privateReference)
    }),
  ))

test('an ordinary request cannot use an invitation reserved for the same member', () =>
  timed(
    Effect.gen(function* () {
      const { board, source, target, store, plan, review, reservation, asTarget, accept } =
        yield* reservedBoard

      const request = sent(plan('send').runId, target, 'ordinary', false)

      yield* store.append(source, request)

      yield* accept(request.request)

      const read = board.read(review('read'), reservation.objective)
      const write = board.mutate(review('create'), fix())

      expect(yield* Effect.flip(asTarget(read))).toMatchObject(boardError('Denied'))
      expect(yield* Effect.flip(asTarget(write))).toMatchObject(boardError('Denied'))
    }),
  ))

test('two live members racing for one task commit only the winning attempt', () =>
  withTeam(({ board, plan, review, reservation }) =>
    Effect.gen(function* () {
      const { objective, revision } = reservation

      expect(yield* board.read(review('read'), objective)).toMatchObject({ revision, ready: [] })

      const created = yield* board.mutate(plan('create'), fix())
      const task = yield* Effect.fromNullishOr(created.created?.[0])
      const claim = { action: { _tag: 'Claim', task } } as const

      const [wins, failures] = yield* Effect.partition(
        [plan('claim'), review('claim')],
        (actor) => board.mutate(actor, claim).pipe(Effect.map((receipt) => ({ actor, receipt }))),
        { concurrency: 2 },
      )

      expect(wins).toHaveLength(1)

      const { actor, receipt } = yield* Effect.fromNullishOr(wins[0])
      const attempt = yield* Effect.fromNullishOr(receipt.attempt)
      const held = { id: task, state: { _tag: 'Claimed', member: actor.threadId, attempt } }

      expect(failures).toMatchObject([{ ...boardError('NotReady'), task: held }])
      expect(receipt).toMatchObject({ objective, revision: 4, task, attempt, claimed: held })

      expect(yield* board.read(plan('verify'), objective)).toMatchObject({
        revision: 4,
        ready: [],
        tasks: [
          {
            id: task,
            state: { _tag: 'Claimed', member: actor.threadId, run: actor.runId, attempt },
          },
        ],
      })
    }),
  ))

test('a recovered handoff rejects the old attempt and unlocks review only on completion', () =>
  withTeam(({ board, plan, review, reservation, reopen, target }) =>
    Effect.gen(function* () {
      const { objective } = reservation
      const created = yield* board.mutate(plan('create'), fix())
      const task = yield* Effect.fromNullishOr(created.created?.[0])

      const dependent = yield* board.mutate(plan('review'), {
        action: {
          _tag: 'Create',
          tasks: [{ title: 'Review', expected: 'Findings', needs: [task] }],
        },
      })

      const next = yield* Effect.fromNullishOr(dependent.created?.[0])

      const first = yield* board.mutate(plan('claim'), { action: { _tag: 'Claim', task } })

      const attempt = yield* Effect.fromNullishOr(first.attempt)
      const resumed = yield* reopen()

      yield* resumed.mutate(plan('release'), { action: { _tag: 'Release', task, attempt } })

      const pending = yield* resumed.read(review('read'), objective)

      expect(pending.ready).toEqual([task])

      const owner = review('take')
      const taken = yield* resumed.mutate(owner, { action: { _tag: 'Claim' } })

      const current = yield* Effect.fromNullishOr(taken.attempt)

      expect(taken.task).toBe(task)
      expect(current).not.toBe(attempt)

      const result = { result: 'Fixed import', evidence: 'Build passed' }
      const late = { action: { _tag: 'Complete', task, attempt, ...result } } as const

      expect(yield* Effect.flip(resumed.mutate(plan('late'), late))).toMatchObject(
        boardError('NotOwner'),
      )

      expect(yield* Effect.flip(resumed.mutate(review('stale'), late))).toMatchObject(
        boardError('NotOwner'),
      )

      yield* resumed.mutate(review('finish'), {
        action: { _tag: 'Complete', task, attempt: current, ...result },
      })

      expect(yield* resumed.read(plan('verify'), objective)).toMatchObject({
        revision: 8,
        ready: [next],
        tasks: [
          {
            id: task,
            state: {
              _tag: 'Completed',
              member: target,
              run: owner.runId,
              attempt: current,
              ...result,
            },
          },
          { id: next, needs: [task], state: { _tag: 'Open' } },
        ],
      })
    }),
  ))

test('turning off collaboration revokes live board access without committing a write', () =>
  withTeam(({ board, plan, review, reservation, allow }) =>
    Effect.gen(function* () {
      const { objective } = reservation
      const before = yield* board.read(review('admit'), objective)

      yield* allow(false)

      const write = board.mutate(plan('create'), fix())

      expect(yield* Effect.flip(write)).toMatchObject(boardError('Denied'))

      expect(yield* Effect.flip(board.read(review('read'), objective))).toMatchObject(
        boardError('Denied'),
      )

      yield* allow(true)

      expect(yield* board.read(review('refresh'), objective)).toEqual(before)
    }),
  ))
