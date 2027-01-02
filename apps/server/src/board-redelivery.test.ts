import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { BoardSnapshot } from '@harness/contracts/board'
import { InputId, RunId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'
import { Statement } from 'effect/sql'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { dispatched, opened, reviewer } from './board-dispatch.fixture.ts'
import { jsonDigest } from './json-digest.ts'
import { makeCanResume, parkedResumption } from './parked-resumption.ts'
import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import {
  ended,
  sent,
  startedTests,
  systemStops,
  userStops,
} from './thread-requests.events.fixture.ts'
import {
  attemptOutcomes,
  completed,
  conversation,
  names,
  requestServer,
} from './thread-requests.fixture.ts'

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))

const recover = Effect.fnUntraced(
  function* (
    room: Pick<Effect.Success<typeof dispatched>, 'database' | 'directory' | 'source' | 'target'>,
  ) {
    const { database, directory, source, target } = room

    const provider = conversation(
      new Map([
        [
          target,
          [
            () => Stream.make(toolCall('board', 'read', {}), responseEnded('ToolUse')),
            reply('Private review.'),
          ],
        ],
      ]),
    )

    const server = yield* requestServer(
      database,
      directory,
      provider,
      undefined,
      undefined,
      undefined,
      { teamPlanning: true },
    )

    const events = yield* pollUntil(
      server.store.read(source),
      (history) =>
        tagged(history, 'ThreadRequestClosed').length > 0 && !server.execution.agentBusy(target),
    )

    return { events, provider, peer: yield* server.store.read(target) }
  },
  (work, { database }) =>
    work.pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped),
)

test.each(['saved', 'queued', 'accepted'])(
  'restart after %s dispatch admits one peer with its original objective and settles once',
  (stage) =>
    run(
      Effect.gen(function* () {
        const room = yield* dispatched
        const { target, source, store, receipt, accepted, objective, identity, saved } = room

        if (stage !== 'saved') {
          yield* store.append(target, receipt)
        }

        if (stage === 'accepted') {
          yield* store.append(target, accepted)
        }

        yield* store.append(source, ended(identity.runId))

        const first = yield* recover(room)

        expect(tagged(first.peer, 'InputQueued')).toHaveLength(1)
        expect(tagged(first.peer, 'InputAccepted')).toHaveLength(1)
        expect(first.provider.requests).toHaveLength(2)
        expect(names(first.provider.requestAt(0))).toContain('board')

        expect(decode(completed(first.provider.requestAt(1), 'read'))).toMatchObject({
          objective,
          revision: 2,
        })

        expect(tagged(first.events, 'ThreadRequestClosed')).toMatchObject([
          { status: 'completed', request: saved.inputId },
        ])

        expect(JSON.stringify(first.events)).not.toContain('Private review.')

        expect(tagged(first.peer, 'InputAccepted')[0]?.runId).toBe(
          first.provider.requestAt(0).runId,
        )

        const second = yield* recover(room)

        expect(second.provider.requests).toEqual([])
        expect(second.events).toEqual(first.events)
        expect(second.peer).toEqual(first.peer)
      }),
    ),
)

test('a retry reuses one invitation at capacity but a conflicting operation does not write', () =>
  run(
    Effect.gen(function* () {
      const { store, source, sql, saved, args, identity, asSource, reopen } = yield* dispatched
      const board = yield* reopen()

      expect(yield* asSource(board.invitePeer(identity, args, false))).toMatchObject({
        reservation: saved,
        closed: false,
        intent: { request: saved.inputId },
      })

      expect(
        yield* Effect.flip(asSource(board.invitePeer(identity, { members: [source] }, true))),
      ).toMatchObject({ reason: 'Conflict' })

      const selector = { ...args, objective: saved.objective }

      expect(
        yield* Effect.flip(asSource(board.invitePeer(identity, selector, true))),
      ).toMatchObject({ reason: 'InvalidInput' })

      expect(tagged(yield* store.read(source), 'ThreadRequested')).toHaveLength(1)
      expect(yield* sql`SELECT count(*) FROM board_dispatches`.values).toEqual([[1]])
      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[2]])

      yield* store.append(source, {
        _tag: 'ThreadRequestClosed',
        request: saved.inputId,
        status: 'completed',
      })

      expect(yield* asSource(board.invitePeer(identity, args, false))).toMatchObject({
        closed: true,
        reservation: saved,
      })

      yield* sql`UPDATE board_invitations SET retired=1`

      expect(yield* Effect.flip(asSource(board.invitePeer(identity, args, false)))).toMatchObject({
        reason: 'Denied',
      })
    }),
  ))

const rejectIntent: Statement.Transformer = (query, sql) =>
  Effect.succeed(
    query.compile()[0].includes('INSERT INTO thread_events')
      ? sql`SELECT * FROM missing_intent`
      : query,
  )

test('an interrupted intent and exhausted request capacity consume no revision or reservation', () =>
  run(
    Effect.gen(function* () {
      const { sql, store, source, invite, asSource, identity, args, board } = yield* opened
      const rejected = Effect.provideService(invite, Statement.CurrentTransformer, rejectIntent)

      expect(yield* Effect.flip(asSource(board.invitePeer(identity, args, false)))).toMatchObject({
        reason: 'Limit',
      })

      expect(yield* Effect.flip(rejected)).toMatchObject({ reason: 'Unavailable' })
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toEqual([])
      expect(yield* sql`SELECT count(*) FROM board_invitations`.values).toEqual([[0]])
      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[1]])
      expect(yield* invite).toMatchObject({ reservation: { revision: 2 }, closed: false })
    }),
  ))

test('a matching private input ID remains private and cannot turn into an invitation', () =>
  run(
    Effect.gen(function* () {
      const { store, sql, source, identity, target, invite } = yield* opened

      const operation = jsonDigest([source, identity.runId, identity.toolCallId])
      const request = InputId.make('invitation:' + jsonDigest([operation, target]))

      const [privateInput] = startedInput(request, reviewer, 'Private message.')

      yield* store.append(target, privateInput)

      expect(yield* Effect.flip(invite)).toMatchObject({ reason: 'Conflict' })
      expect(tagged(yield* store.read(source), 'ThreadRequested')).toEqual([])
      expect(tagged(yield* store.read(target), 'InputWithdrawn')).toEqual([])
      expect(yield* sql`SELECT count(*) FROM board_invitations`.values).toEqual([[0]])
    }),
  ))

test.each([
  { reason: 'recipient stop', admitted: 0, withdrawn: 1 },
  { reason: 'retirement', admitted: 0, withdrawn: 1 },
  { reason: 'disabled coordination', admitted: 0, withdrawn: 1 },
  { reason: 'revoked binding', admitted: 1, withdrawn: 0 },
])('recovery refuses a saved peer after $reason', ({ reason, admitted, withdrawn }) =>
  run(
    Effect.gen(function* () {
      const room = yield* dispatched
      const { target, receipt, accepted, store, sql, allow } = room

      yield* store.append(target, receipt)

      switch (reason) {
        case 'retirement':
          yield* sql`UPDATE board_invitations SET retired=1`

          break
        case 'disabled coordination':
          yield* allow(false)

          break
        case 'recipient stop':
          yield* store.append(target, userStops(reviewer))

          break
        case 'revoked binding':
          yield* store.append(target, accepted)

          yield* sql`UPDATE board_runs SET revoked=1 WHERE thread_id=${target}`

          break
      }

      const { events, provider, peer } = yield* recover(room)

      expect(provider.requests).toHaveLength(0)
      expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])
      expect(tagged(peer, 'InputAccepted')).toHaveLength(admitted)
      expect(tagged(peer, 'InputWithdrawn')).toHaveLength(withdrawn)
    }),
  ),
)

test.each([
  { reason: 'the user stops the agent that invited it', member: 'source', end: userStops },
  { reason: 'Harness ends an earlier wait of the peer', member: 'target', end: systemStops },
  {
    reason: 'that agent changes its account',
    member: 'source',
    end: (runId: RunId) => ({ _tag: 'ProviderAccountChanged', runId }) as const,
  },
] as const)('recovery delivers a saved peer after $reason', ({ member, end }) =>
  run(
    Effect.gen(function* () {
      const room = yield* dispatched
      const { target, identity, receipt, store } = room

      yield* store.append(target, receipt)

      yield* store.append(room[member], end(identity.runId))

      const { events, peer } = yield* recover(room)

      expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
      expect(tagged(peer, 'InputAccepted')).toHaveLength(1)
      expect(tagged(peer, 'InputWithdrawn')).toEqual([])
    }),
  ),
)

test('a request that waits in the queue of a member is withdrawn when the user stopped that member', () =>
  run(
    Effect.gen(function* () {
      const room = yield* opened
      const { source, target, store, identity } = room
      const inputId = InputId.make('question')
      const runId = RunId.make('private')

      const queued = {
        _tag: 'InputQueued',
        inputId,
        text: 'question',
        origin: { thread: source, request: inputId, kind: 'Request' },
        delivery: 'FollowUp',
        attachments: [],
        mentions: [],
      } as const

      yield* store.appendBatch(source, [
        sent(identity.runId, target, 'question', false),
        ended(identity.runId),
      ])

      yield* store.appendBatch(target, [
        queued,
        ...startedInput(InputId.make('dm'), runId),
        userStops(runId),
      ])

      const { events, peer, provider } = yield* recover(room)

      expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([{ status: 'cancelled' }])
      expect(tagged(peer, 'InputWithdrawn')).toMatchObject([{ inputId }])
      expect(provider.requests).toEqual([])
    }),
  ))

test.each(['inline', 'resident'])(
  'the %s writer denies acceptance without its exclusive queued receipt and rechecks eligibility at both writes',
  (mode) =>
    run(
      Effect.gen(function* () {
        const room = yield* dispatched
        const { database, target, source, sql, saved, receipt, accepted } = room

        const check = Effect.gen(function* () {
          const store = yield* ThreadStore

          const guard = {
            coordination: {
              source,
              target,
              invitation: { objective: saved.objective, target, request: saved.inputId },
            },
          }

          const accept = store.appendBatch(target, [accepted], undefined, guard)
          const enqueue = store.appendBatch(target, [receipt], undefined, guard)

          expect(yield* accept).toEqual([])

          yield* sql`UPDATE threads SET read_only=1 WHERE id=${target}`

          expect(yield* enqueue).toEqual([])

          yield* sql`UPDATE threads SET read_only=0 WHERE id=${target}`

          expect(yield* enqueue).toHaveLength(1)
          expect(yield* enqueue).toEqual([])

          yield* sql`UPDATE board_invitations SET retired=1`

          expect(yield* accept).toEqual([])
          expect(yield* sql`SELECT objective FROM board_runs WHERE thread_id=${target}`).toEqual([])
        }).pipe(Effect.provide(ThreadStore.sqlite(database)))

        yield* mode === 'resident'
          ? check.pipe(Effect.provide(residentDatabaseWorkers(database)))
          : check
      }),
    ),
)

const background = Effect.fnUntraced(function* (two = false) {
  const room = yield* dispatched
  const { source, target, identity, receipt, accepted, store } = room

  yield* store.append(source, ended(identity.runId))

  yield* store.appendBatch(target, [
    receipt,
    accepted,
    startedTests(reviewer, 14, 'Private command title'),
    ...(two ? [startedTests(reviewer, 15, 'Other')] : []),
    {
      _tag: 'RunEnded',
      runId: reviewer,
      waits: [{ id: 14, runId: reviewer }, ...(two ? [{ id: 15, runId: reviewer }] : [])],
    },
  ])

  return room
})

test.each(['waiting', 'queued', 'accepted'])(
  'a peer background follow-up at %s reaches the same Board with no new invitation or authority',
  (stage) =>
    run(
      Effect.gen(function* () {
        const room = yield* background()

        if (stage !== 'waiting') {
          const inputId = InputId.make('invitation:follow-up')

          yield* room.store.append(room.target, {
            ...room.receipt,
            inputId,
            text: '',
            continuation: true,
            mayNotify: true,
            background: [{ id: 14, name: 'Private command title', status: 'error', lost: true }],
          })

          if (stage === 'accepted') {
            yield* room.store.append(room.target, {
              _tag: 'InputAccepted',
              inputId,
              runId: RunId.make('resumed'),
            })
          }
        }

        const { events, peer, provider } = yield* recover(room)

        expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
        expect(JSON.stringify(events)).not.toContain('Private command title')
        expect(tagged(peer, 'InputAccepted')).toHaveLength(2)
        expect(names(provider.requestAt(0))).not.toContain('invite_peers')
        expect(names(provider.requestAt(0))).toContain('board')

        expect(decode(completed(provider.requestAt(1), 'read'))).toMatchObject({
          objective: room.objective,
        })

        expect(JSON.stringify(provider.requestAt(0).messages)).toContain('Private command title')
      }),
    ),
)

test('retiring an invitation prevents its background work from starting the model', () =>
  run(
    Effect.gen(function* () {
      const room = yield* background()

      yield* room.sql`UPDATE board_invitations SET retired=1`

      const { peer, provider } = yield* recover(room)

      expect(tagged(peer, 'InputAccepted')).toHaveLength(1)
      expect(provider.requests).toHaveLength(0)
    }),
  ))

test.each(['queued', 'accepted'])(
  'recovery refuses a %s invitation receipt with another authority',
  (stage) =>
    run(
      Effect.gen(function* () {
        const room = yield* dispatched
        const { receipt, accepted, store, target } = room

        yield* store.appendBatch(target, [
          { ...receipt, mayCoordinate: true },
          ...(stage === 'accepted' ? [accepted] : []),
        ])

        const { events, provider } = yield* recover(room)

        expect(provider.requests).toHaveLength(0)
        expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([{ status: 'unavailable' }])
      }),
    ),
)

test('the peer rechecks the original invitation before resuming for a worker reply', () =>
  run(
    Effect.gen(function* () {
      const { store, source, identity, database, target, receipt, accepted, allow } =
        yield* dispatched

      yield* store.append(source, ended(identity.runId))

      yield* store.appendBatch(target, [receipt, accepted])

      const current = parkedResumption(yield* store.read(target), true)
      const canResume = makeCanResume(database, () => Effect.succeed(false), true)

      expect(yield* canResume(target, current)).toBe(true)

      yield* allow(false)

      expect(yield* canResume(target, current)).toBe(false)
    }),
  ))

test.each(['held', 'queued'])(
  'revocation at %s closes an invitation without stranding a private follow-up',
  (stage) =>
    run(
      Effect.gen(function* () {
        const { database, source, store, target, project, sql, receipt, allow } =
          yield* background(true)

        if (stage === 'queued') {
          yield* store.appendBatch(
            target,
            [14, 15].map(
              (id) =>
                ({
                  ...receipt,
                  inputId: InputId.make('invitation:continue' + id),
                  text: '',
                  continuation: true,
                  mayNotify: true,
                  background: [{ id, status: 'completed' }],
                }) as const,
            ),
          )

          yield* allow(false)
        } else {
          yield* sql`UPDATE board_invitations SET retired=1`
        }

        expect(yield* attemptOutcomes(database, source, project)).toEqual([])

        expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
          { status: 'unavailable' },
        ])

        expect((yield* store.backgroundWaits(target)).filter((wait) => wait.inputId)).toEqual([])
      }),
    ),
)
