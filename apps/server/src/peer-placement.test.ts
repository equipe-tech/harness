import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { PeerAdmission } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { deliveryRoom } from './room-delivery.fixture.ts'
import { createThread, run } from './scenario.test-utils.ts'

const target = ThreadId.make('new-peer')
const inputId = InputId.make('invite')
const admit = () => Effect.void
const denied = Effect.fail(new WorkspaceError({ reason: 'Unauthorized' }))
const refuseCheck: PeerAdmission = (_, stage) => (stage === 'Check' ? denied : Effect.void)

const peer = Effect.gen(function* () {
  const { server, database, source, project, group, policy } = yield* deliveryRoom
  const { creation, catalog } = yield* server()

  const request = {
    project,
    inputId,
    checkout: { _tag: 'Current' } as const,
    text: 'Review',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  }

  const place = (admission?: PeerAdmission, sender = source) =>
    creation.placeAgent(target, { ...request, group }, undefined, sender, undefined, admission)

  return { database, source, request, creation, catalog, place, group, policy }
})

test('standalone peer admission reads one roster snapshot while a sibling joins', () =>
  run(
    Effect.gen(function* () {
      const { database, source, request, catalog, group, policy } = yield* peer
      const sibling = yield* createThread(database, request.project)

      const check: PeerAdmission = (sql) =>
        Effect.gen(function* () {
          const roster =
            sql`SELECT id FROM threads WHERE json_extract(thread_group, '$.id') = ${group}`.pipe(
              Effect.orDie,
            )

          expect(yield* roster).toHaveLength(2)

          using external = new Database(database)

          external.run(
            'UPDATE threads SET thread_group = (SELECT thread_group FROM threads WHERE id = ?) WHERE id = ?',
            [source, sibling],
          )

          expect(yield* roster).toHaveLength(2)
        })

      yield* catalog.starts
        .checkAgentGroup({ ...request, group }, source, check)
        .pipe(Effect.provideService(SqlClient.BeginTransaction, 'BEGIN'))

      expect((yield* policy.get(request.project)).groups[0]?.threads).toContain(sibling)
    }),
  ))

test('peer admission requires a named group that includes the source', () =>
  run(
    Effect.gen(function* () {
      const { database, source, request, creation, catalog, place } = yield* peer
      const outsider = yield* createThread(database, request.project)
      const implicit = creation.placeAgent(target, request, undefined, source, undefined, admit)
      const invalid = { _tag: 'Failure', failure: { reason: 'InvalidSettings' } }

      expect(yield* Effect.result(implicit)).toMatchObject(invalid)
      expect(yield* Effect.result(place(admit, outsider))).toMatchObject(invalid)
      expect(yield* catalog.starts.openAllocation(target, inputId)).toEqual(Option.none())
    }),
  ))

test('refuses an unapproved reservation and rolls back a denied admission with the insert', () =>
  run(
    Effect.gen(function* () {
      const { place, catalog } = yield* peer
      const unauthorized = { _tag: 'Failure', failure: { reason: 'Unauthorized' } }

      expect(yield* Effect.result(place(refuseCheck))).toMatchObject(unauthorized)
      expect(yield* catalog.starts.openAllocation(target, inputId)).toEqual(Option.none())

      const refuseInsert: PeerAdmission = (sql, stage) =>
        stage === 'Check'
          ? Effect.void
          : sql`UPDATE agent_thread_starts SET request_digest = NULL WHERE id = ${target}`.pipe(
              Effect.orDie,
              Effect.andThen(denied),
            )

      expect(yield* Effect.result(place(refuseInsert))).toMatchObject(unauthorized)
      expect(yield* catalog.find(target)).toEqual(Option.none())
      expect(Option.isSome(yield* catalog.starts.openAllocation(target, inputId))).toBe(true)
      expect(yield* Effect.result(place(refuseCheck))).toMatchObject(unauthorized)
    }),
  ))

test('only another peer retry can join an in-flight admission', () =>
  run(
    Effect.gen(function* () {
      const { place, catalog } = yield* peer
      const inserting = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const hold: PeerAdmission = (_, stage) =>
        stage === 'Insert'
          ? Deferred.succeed(inserting, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void

      const first = yield* Effect.forkChild(place(hold))

      yield* Deferred.await(inserting)

      const retry = yield* Effect.forkChild(place(admit), { startImmediately: true })
      const ordinary = yield* Effect.forkChild(Effect.result(place()), { startImmediately: true })

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(first)

      yield* Fiber.join(retry)

      expect(yield* Fiber.join(ordinary)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'InvalidInput' },
      })

      expect(yield* catalog.createdBy(inputId)).toEqual(Option.some(target))
    }),
  ))
