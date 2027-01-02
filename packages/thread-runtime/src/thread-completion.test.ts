import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { makeCoordination } from './coordination.ts'
import {
  run,
  fixture,
  saved,
  runId,
  inputId,
  toolCallId,
  accepted,
  ended,
  failure,
  queued,
  snooze,
  complete,
} from './thread-lifecycle.fixture.ts'
import { setCollaboration } from './thread-starts.fixture.ts'

const requested = (request: InputId, target: ThreadId) =>
  ({
    _tag: 'ThreadRequested',
    request,
    target,
    runId,
    toolCallId,
    text: 'Review',
    notify: true,
  }) as const

test('standalone completion respects queued and withdrawn inputs before the event index upgrade', () =>
  run(
    Effect.gen(function* () {
      const { id, filename, store, change } = yield* fixture

      yield* store.append(id, queued)

      using db = new Database(filename)

      db.exec(`
        DROP INDEX thread_events_delivery_settled_case;
        CREATE INDEX thread_events_delivery_settled ON thread_events (thread_id, sequence)
          WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
            IN ('InputWithdrawn', 'ThreadRequestClosed', 'ThreadNotificationSkipped') END;
      `)

      expect(yield* Effect.flip(change(complete(id, 1)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.append(id, { _tag: 'InputWithdrawn', inputId })

      expect((yield* change(complete(id, 2))).state).toBe('Completed')

      expect(
        db
          .query("SELECT name FROM sqlite_schema WHERE name GLOB 'thread_events_delivery_settled*'")
          .values(),
      ).toEqual([['thread_events_delivery_settled']])
    }),
  ))

test('standalone completion checks owed outcomes before the wait table exists', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, peer, store, change } = yield* fixture
      const plain = yield* peer()
      const target = yield* peer()
      const request = InputId.make('review')
      const wake = RunId.make('wake')

      yield* store.appendBatch(plain, [accepted, ended])

      yield* store.appendBatch(id, [
        accepted,
        { _tag: 'ThreadRequested', request, target, runId, toolCallId, text: '', notify: true },
        ended,
        { _tag: 'ThreadRequestClosed', request, status: 'completed' },
      ])

      using db = new Database(filename)

      db.exec(`
        DROP TRIGGER thread_rewinds_track;
        DROP TABLE thread_rewinds;
        DROP TRIGGER request_waits_track;
        DROP TABLE request_waits;
      `)

      expect((yield* change(complete(plain, 2))).state).toBe('Completed')
      expect(yield* Effect.flip(change(complete(id, 4)))).toMatchObject({ reason: 'OpenRun' })

      const settle = db.query(
        'INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)',
      )

      settle.run(
        id,
        5,
        JSON.stringify({ _tag: 'InputAccepted', inputId: 'outcome:review', runId: wake }),
      )

      settle.run(id, 6, JSON.stringify({ _tag: 'RunEnded', runId: wake }))

      expect((yield* change(complete(id, 6))).state).toBe('Completed')
    }),
  ))

test('a request of a replaced message no longer keeps the sender open', () =>
  run(
    Effect.gen(function* () {
      const { id, peer, store, change } = yield* fixture
      const request = requested(InputId.make('review'), yield* peer())

      yield* store.appendBatch(id, [queued, accepted, request, ended])

      expect(yield* Effect.flip(change(complete(id, 4)))).toMatchObject({ reason: 'OpenRun' })

      const edited = { inputId: InputId.make('edited'), runId: RunId.make('edited-run') }

      yield* store.appendBatch(id, [
        { _tag: 'HistoryRewound', first: 2, inputId },
        { _tag: 'InputWithdrawn', inputId },
        { ...queued, inputId: edited.inputId },
        { _tag: 'InputAccepted', ...edited },
        { _tag: 'RunEnded', runId: edited.runId },
      ])

      expect((yield* change(complete(id, 9))).state).toBe('Completed')
    }),
  ))

test('keeps queued input, open tasks and paused workers visible until each is settled', () =>
  run(
    Effect.gen(function* () {
      const { catalog, id, store, change } = yield* fixture
      const worker = ThreadId.make('worker')

      yield* catalog.prepareWorker(worker, id)

      expect(yield* Effect.flip(change(complete(worker)))).toMatchObject({ reason: 'WorkerThread' })

      yield* store.appendBatch(id, [queued, { _tag: 'ProviderAccountChanged', runId }])

      expect(yield* Effect.flip(change(complete(id, 2)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.appendBatch(id, [
        { _tag: 'InputWithdrawn', inputId },
        { _tag: 'TaskDelegated', runId, toolCallId, worker, task: 'Check' },
        ended,
      ])

      expect(yield* Effect.flip(change(complete(id, 5)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.appendBatch(id, [{ _tag: 'TaskFinished', runId, toolCallId }, ended])

      yield* store.appendBatch(worker, [accepted, { _tag: 'RunPaused', runId, ...failure }])

      expect(yield* Effect.flip(change(complete(id, 7)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.append(worker, ended)

      expect((yield* change(complete(id, 7))).state).toBe('Completed')
    }),
  ))

test('protects both sides of a request and the sender until the notification is consumed', () =>
  run(
    Effect.gen(function* () {
      const { id, peer, store, change } = yield* fixture
      const target = yield* peer()
      const request = InputId.make('review')

      yield* store.appendBatch(id, [accepted, requested(request, target), ended])

      expect(yield* Effect.flip(change(complete(target)))).toMatchObject({ reason: 'OpenRun' })
      expect(yield* Effect.flip(change(complete(id, 3)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.append(id, { _tag: 'ThreadRequestClosed', request, status: 'completed' })

      expect((yield* change(complete(target))).state).toBe('Completed')
      expect(yield* Effect.flip(change(complete(id, 4)))).toMatchObject({ reason: 'OpenRun' })

      const notification = InputId.make('outcome:review')
      const wake = RunId.make('wake')

      yield* store.appendBatch(id, [
        {
          ...queued,
          inputId: notification,
          origin: { thread: target, request, kind: 'Outcome' },
        },
        { _tag: 'InputAccepted', inputId: notification, runId: wake },
        { _tag: 'RunEnded', runId: wake },
      ])

      expect((yield* change(complete(id, 7))).state).toBe('Completed')
    }),
  ))

test('an outcome held by a cancelled sender does not block completion', () =>
  run(
    Effect.gen(function* () {
      const { id, peer, store, change } = yield* fixture
      const target = yield* peer()
      const request = InputId.make('held')

      yield* store.appendBatch(id, [
        accepted,
        requested(request, target),
        { _tag: 'RunCancelled', runId },
      ])

      expect(yield* Effect.flip(change(complete(id, 3)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.appendBatch(id, [
        { _tag: 'ThreadRequestClosed', request, status: 'completed' },
        {
          ...queued,
          inputId: InputId.make('outcome:held'),
          origin: { thread: target, request, kind: 'Outcome' },
        },
      ])

      expect((yield* change(complete(id, 5))).state).toBe('Completed')
    }),
  ))

test.each([
  { source: 'the current settlement index', indexes: ['thread_events_delivery_settled_case'] },
  { source: 'no settlement index', indexes: [] },
])('lets the sender complete once an owed notification is skipped with $source', ({ indexes }) =>
  run(
    Effect.gen(function* () {
      const { id, filename, peer, store, change } = yield* fixture
      const target = yield* peer()
      const request = InputId.make('skipped')

      yield* store.appendBatch(id, [
        accepted,
        requested(request, target),
        ended,
        { _tag: 'ThreadRequestClosed', request, status: 'completed' },
      ])

      using db = new Database(filename)

      if (indexes.length === 0) {
        db.run('DROP INDEX thread_events_delivery_settled_case')
      }

      expect(yield* Effect.flip(change(complete(id, 4)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.append(id, { _tag: 'ThreadNotificationSkipped', request })

      expect((yield* change(complete(id, 5))).state).toBe('Completed')

      expect(
        db
          .query("SELECT name FROM sqlite_schema WHERE name GLOB 'thread_events_delivery_settled*'")
          .values()
          .flat(),
      ).toEqual([...indexes])

      expect(saved(filename, id)).toMatchObject({ state: 'Completed', reason: 'Manual' })
    }),
  ),
)

test('a skipped notification already queued blocks completion until its input is withdrawn', () =>
  run(
    Effect.gen(function* () {
      const { id, filename, peer, store, change } = yield* fixture
      const target = yield* peer()
      const request = InputId.make('revoked')
      const notification = InputId.make('outcome:revoked')

      yield* store.appendBatch(id, [
        accepted,
        requested(request, target),
        ended,
        { _tag: 'ThreadRequestClosed', request, status: 'completed' },
        {
          ...queued,
          inputId: notification,
          origin: { thread: target, request, kind: 'Outcome' },
        },
        { _tag: 'ThreadNotificationSkipped', request },
      ])

      expect(yield* Effect.flip(change(complete(id, 6)))).toMatchObject({ reason: 'OpenRun' })

      yield* store.append(id, { _tag: 'InputWithdrawn', inputId: notification })

      yield* change(complete(id, 7))

      expect(saved(filename, id)).toMatchObject({ state: 'Completed', reason: 'Manual' })
    }),
  ))

test('serializes an automatic decision with incoming work so a late input always wins', () =>
  run(
    Effect.gen(function* () {
      const { id, catalog, filename, store, change } = yield* fixture
      const checking = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      yield* store.appendBatch(id, [accepted, ended])

      yield* catalog.markRead(id, 2)

      const decision = yield* change(complete(id, 2), {
        reason: 'Inactivity',
        guard: () =>
          Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(release))),
      }).pipe(Effect.forkChild)

      yield* Deferred.await(checking)

      const input = yield* store
        .append(id, { ...queued, inputId: InputId.make('next') })
        .pipe(Effect.forkChild({ startImmediately: true }))

      yield* Deferred.succeed(release, undefined)

      expect(yield* Fiber.join(decision)).toMatchObject({
        state: 'Completed',
        reason: 'Inactivity',
      })

      expect((yield* Fiber.join(input)).sequence).toBe(3)
      expect(saved(filename, id).state).toBe('Active')
    }),
  ))

test('rolls back a rejected automatic guard and preserves history and organization on manual completion', () =>
  run(
    Effect.gen(function* () {
      const { id, catalog, filename, store, change } = yield* fixture
      const events = yield* store.appendBatch(id, [accepted, ended])

      const rejected = yield* Effect.flip(
        change(complete(id, 2), {
          reason: 'Merged',
          guard: (sql) =>
            Effect.gen(function* () {
              yield* sql`UPDATE threads SET read_sequence = 2 WHERE id = ${id}`

              return yield* new WorkspaceError({ reason: 'InvalidSettings' })
            }),
        }),
      )

      expect(rejected.reason).toBe('InvalidSettings')

      yield* makeCoordination(filename).group({
        project: '/project',
        action: 'create',
        name: 'Team',
        threads: [id],
      })

      yield* catalog.organization.pin(id, 45)

      const completed = yield* change(complete(id, 2))

      expect(saved(filename, id)).toMatchObject({ state: 'Completed', reason: 'Manual' })
      expect(yield* store.read(id)).toEqual(events)

      using db = new Database(filename, { readonly: true })

      expect(
        db
          .query(
            `SELECT read_sequence, archived_at, pinned_at, json_extract(thread_group, '$.name') AS name, cwd FROM threads`,
          )
          .get(),
      ).toEqual({
        read_sequence: 0,
        archived_at: null,
        pinned_at: 45,
        name: 'Team',
        cwd: '/project',
      })

      yield* TestClock.setTime(230)

      const active = yield* change({
        id,
        sequence: 2,
        revision: completed.revision,
        change: { _tag: 'Reopen' },
      })

      expect(active).toEqual({
        state: 'Active',
        at: 230,
        revision: expect.any(String),
        never: false,
      })

      expect(active.revision).not.toBe(completed.revision)
    }),
  ))

test('undoing completion restores an unexpired snooze in one write and leaves expired snoozes active', () =>
  run(
    Effect.gen(function* () {
      const { id, filename, change } = yield* fixture
      const base = { id, sequence: 0 }
      const timed = { until: 500, wakeOnResult: true }
      const undo = { _tag: 'Reopen', snooze: timed } as const

      const opted = yield* change({
        ...base,
        revision: null,
        change: { _tag: 'Automatic', never: true },
      })

      expect(
        yield* Effect.flip(change({ ...base, revision: opted.revision, change: undo })),
      ).toMatchObject({ reason: 'InvalidSettings' })

      const prior = yield* change({
        ...base,
        revision: opted.revision,
        change: { _tag: 'Snooze', ...timed },
      })

      const completed = yield* change(complete(id, 0, prior.revision))

      using db = new Database(filename)

      db.run(`CREATE TRIGGER reject_intermediate_wake BEFORE UPDATE OF lifecycle ON threads
        WHEN json_extract(NEW.lifecycle, '$.state') = 'Active'
        BEGIN SELECT RAISE(ABORT, 'unexpected wake'); END`)

      yield* TestClock.setTime(499)

      const restored = yield* change({ ...base, revision: completed.revision, change: undo })

      expect(saved(filename, id)).toEqual({
        ...timed,
        state: 'Snoozed',
        at: 499,
        never: true,
        revision: restored.revision,
      })

      expect(restored.revision).not.toBe(completed.revision)

      const again = yield* change(complete(id, 0, restored.revision))

      db.run('DROP TRIGGER reject_intermediate_wake')

      yield* TestClock.setTime(500)

      const expired = yield* change({ ...base, revision: again.revision, change: undo })

      expect(expired).toEqual({
        state: 'Active',
        at: 500,
        never: true,
        revision: expect.any(String),
      })

      const indefinite = yield* change({ ...base, revision: expired.revision, change: snooze })
      const last = yield* change(complete(id, 0, indefinite.revision))

      expect(
        yield* change({
          ...base,
          revision: last.revision,
          change: { _tag: 'Reopen', snooze: { until: null, wakeOnResult: false } },
        }),
      ).toEqual({
        state: 'Snoozed',
        wakeOnResult: false,
        at: 500,
        never: true,
        revision: expect.any(String),
      })
    }),
  ))

test('requires current collaboration and protects unread, pinned and failed results from non-user completion', () =>
  run(
    Effect.gen(function* () {
      const { id, peer, catalog, filename, store, change } = yield* fixture
      const source = yield* peer()
      const collaborate = (value: boolean) => setCollaboration(filename, value)

      yield* store.appendBatch(id, [accepted, ended])

      const agent = change(complete(id, 2), { source })
      const automatic = change(complete(id, 2), { reason: 'Inactivity' })

      expect(yield* Effect.flip(agent)).toMatchObject({ reason: 'Busy' })
      expect(yield* Effect.flip(automatic)).toMatchObject({ reason: 'Busy' })

      yield* catalog.markRead(id, 2)

      yield* catalog.organization.pin(id, 1)

      expect(yield* Effect.flip(agent)).toMatchObject({ reason: 'Busy' })
      expect(yield* Effect.flip(automatic)).toMatchObject({ reason: 'Busy' })

      yield* catalog.organization.pin(id, null)

      expect(
        yield* Effect.flip(change({ ...complete(id, 2), change: snooze }, { source })),
      ).toMatchObject({ reason: 'Unauthorized' })

      yield* collaborate(false)

      expect(yield* Effect.flip(agent)).toMatchObject({ reason: 'Unauthorized' })

      yield* collaborate(true)

      const completed = yield* agent
      const target = { id, revision: completed.revision, sequence: 2 }

      expect(completed.state).toBe('Completed')

      expect(
        yield* Effect.flip(
          change(
            {
              ...target,
              change: { _tag: 'Reopen', snooze: { until: null, wakeOnResult: false } },
            },
            { source },
          ),
        ),
      ).toMatchObject({ reason: 'Unauthorized' })

      expect((yield* change({ ...target, change: { _tag: 'Reopen' } }, { source })).state).toBe(
        'Active',
      )

      yield* store.appendBatch(id, [accepted, { ...ended, failure }])

      yield* catalog.markRead(id, 4)

      const failed = complete(id, 4, saved(filename, id).revision)

      expect(yield* Effect.flip(change(failed, { source }))).toMatchObject({ reason: 'Busy' })

      expect(yield* Effect.flip(change(failed, { reason: 'Merged' }))).toMatchObject({
        reason: 'Busy',
      })
    }),
  ))
