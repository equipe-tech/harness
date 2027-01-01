import { expect, test } from 'bun:test'

import type { BoardAction, BoardError, BoardMutation, BoardReceipt } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { timed } from './room-delivery.fixture.ts'
import { tagged } from './scenario.test-utils.ts'
import {
  directedBoard,
  goal,
  privateReference,
  reservedBoard,
  startBoard,
  withTeam,
} from './team-board.fixture.ts'
import { sent } from './thread-requests.events.fixture.ts'
import { projectPair } from './thread-requests.fixture.ts'

const boardError = (reason: BoardError['reason']) => ({ _tag: 'BoardError', reason })

const atRevision = ({ objective, revision }: BoardReceipt, action: BoardAction): BoardMutation => ({
  objective,
  revision,
  action,
})

const fix = {
  _tag: 'Create',
  title: 'Fix import',
  expected: 'Build passes',
  needs: [],
} satisfies BoardAction

test('a solo run opens a room for the original thread only on its own user input', () =>
  timed(
    Effect.gen(function* () {
      const pair = yield* projectPair
      const { audience, inputId, board, plan, asSource } = yield* startBoard(pair)
      const direction = { threadId: pair.source, inputId, audience: yield* audience }
      const unrelated = { ...direction, inputId: InputId.make('other') }

      expect(direction.audience).toBeNull()

      expect(
        yield* Effect.flip(asSource(board.open(plan('other'), goal, unrelated))),
      ).toMatchObject(boardError('Denied'))

      yield* asSource(board.open(plan('open'), goal, direction))

      expect(yield* audience).toMatchObject({ members: [pair.source], revision: 1 })
    }),
  ))

test('a new room post invalidates approval until the user covers the updated history', () =>
  timed(
    Effect.gen(function* () {
      const {
        board,
        direction,
        audience,
        plan,
        asSource,
        project,
        group,
        room,
        source,
        target,
        save,
      } = yield* directedBoard

      expect(direction.audience).toMatchObject({ project, group, room, sequence: 0, revision: 0 })
      expect(new Set(direction.audience.members)).toEqual(new Set([source, target]))

      yield* save('Later')

      const stale = asSource(board.open(plan('stale'), goal, direction))

      expect(yield* Effect.flip(stale)).toMatchObject(boardError('Changed'))

      const updated = yield* Effect.fromNullishOr(yield* audience)

      expect(updated).toEqual({ ...direction.audience, sequence: 1 })

      const approved = { ...direction, audience: updated }

      expect(yield* asSource(board.open(plan('open'), goal, approved))).toMatchObject({
        revision: 1,
      })
    }),
  ))

test('reopening replays exact receipts without redelivery or publishing the private input', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { board, reopen, direction, opened, invite, reservation, asSource, plan } = team
      const { objective, revision } = reservation
      const create = atRevision(reservation, fix)
      const receipt = yield* asSource(board.mutate(plan('create'), create))
      const task = yield* Effect.fromNullishOr(receipt.task)
      const resumed = yield* reopen()

      expect(opened).toEqual({ objective, revision: 1 })
      expect(revision).toBe(2)
      expect(yield* asSource(resumed.open(plan('open'), goal, direction))).toEqual(opened)
      expect(yield* asSource(resumed.invite(plan('invite'), invite))).toEqual(reservation)
      expect(yield* asSource(resumed.mutate(plan('create'), create))).toEqual(receipt)

      const conflict = { ...create, action: { ...fix, title: 'Different task' } }

      expect(yield* Effect.flip(asSource(resumed.mutate(plan('create'), conflict)))).toMatchObject(
        boardError('Conflict'),
      )

      expect(tagged(yield* team.store.read(team.target), 'InputQueued')).toEqual([])

      yield* team.accept()

      const snapshot = yield* team.asTarget(resumed.read(team.review('read'), objective))

      expect(snapshot).toMatchObject({
        objective,
        revision: 3,
        origin: team.source,
        ...goal,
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
      const write = board.mutate(review('create'), atRevision(reservation, fix))

      expect(yield* Effect.flip(asTarget(read))).toMatchObject(boardError('Denied'))
      expect(yield* Effect.flip(asTarget(write))).toMatchObject(boardError('Denied'))
    }),
  ))

test('two live members racing for one task commit only the winning attempt', () =>
  withTeam(({ board, plan, review, reservation }) =>
    Effect.gen(function* () {
      const { objective, revision } = reservation

      expect(yield* board.read(review('read'), objective)).toMatchObject({ revision, ready: [] })

      const created = yield* board.mutate(plan('create'), atRevision(reservation, fix))
      const task = yield* Effect.fromNullishOr(created.task)
      const claim = atRevision(created, { _tag: 'Claim', task })

      const [wins, failures] = yield* Effect.partition(
        [plan('claim'), review('claim')],
        (actor) => board.mutate(actor, claim).pipe(Effect.map((receipt) => ({ actor, receipt }))),
        { concurrency: 2 },
      )

      expect(wins).toHaveLength(1)
      expect(failures).toMatchObject([boardError('Changed')])

      const { actor, receipt } = yield* Effect.fromNullishOr(wins[0])
      const attempt = yield* Effect.fromNullishOr(receipt.attempt)

      expect(receipt).toEqual({ objective, revision: 4, task, attempt })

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
      const created = yield* board.mutate(plan('create'), atRevision(reservation, fix))
      const task = yield* Effect.fromNullishOr(created.task)

      const dependent = yield* board.mutate(
        plan('review'),
        atRevision(created, {
          _tag: 'Create',
          title: 'Review',
          expected: 'Findings',
          needs: [task],
        }),
      )

      const next = yield* Effect.fromNullishOr(dependent.task)

      const first = yield* board.mutate(
        plan('claim'),
        atRevision(dependent, { _tag: 'Claim', task }),
      )

      const attempt = yield* Effect.fromNullishOr(first.attempt)
      const resumed = yield* reopen()

      const released = yield* resumed.mutate(
        plan('release'),
        atRevision(first, { _tag: 'Release', task, attempt }),
      )

      const pending = yield* resumed.read(review('read'), objective)

      expect(pending.ready).toEqual([task])

      const owner = review('take')
      const taken = yield* resumed.mutate(owner, atRevision(released, { _tag: 'Claim' }))

      const current = yield* Effect.fromNullishOr(taken.attempt)

      expect(taken.task).toBe(task)
      expect(current).not.toBe(attempt)

      const result = { result: 'Fixed import', evidence: 'Build passed' }
      const late = atRevision(taken, { _tag: 'Complete', task, attempt, ...result })

      expect(yield* Effect.flip(resumed.mutate(plan('late'), late))).toMatchObject(
        boardError('NotOwner'),
      )

      expect(yield* Effect.flip(resumed.mutate(review('stale'), late))).toMatchObject(
        boardError('NotOwner'),
      )

      yield* resumed.mutate(
        review('finish'),
        atRevision(taken, { _tag: 'Complete', task, attempt: current, ...result }),
      )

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

      const write = board.mutate(plan('create'), atRevision(reservation, fix))

      expect(yield* Effect.flip(write)).toMatchObject(boardError('Denied'))

      expect(yield* Effect.flip(board.read(review('read'), objective))).toMatchObject(
        boardError('Denied'),
      )

      yield* allow(true)

      expect(yield* board.read(review('refresh'), objective)).toEqual(before)
    }),
  ))
