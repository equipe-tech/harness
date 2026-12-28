import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, NoticeId, ResponseId, ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Context, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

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
import { makeThreadLifecycle } from './thread-lifecycle.ts'
import { makeThreadAuthority, threadCatalogLayer } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

test('a queued notice wakes neither a snoozed nor a completed thread', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, store, change } = yield* fixture

      const notice = (name: string) =>
        store.append(id, {
          _tag: 'ThreadNoticeQueued',
          notice: NoticeId.make(name),
          source: ThreadId.make('lead'),
          text: 'Hold.',
        })

      yield* store.appendBatch(id, [queued, accepted, ended])

      const snoozed = yield* change({ id, sequence: 3, revision: null, change: snooze })

      yield* notice('first')

      expect(saved(filename, id)).toEqual(snoozed)

      const completed = yield* change({
        id,
        sequence: 4,
        revision: snoozed.revision,
        change: { _tag: 'Complete' },
      })

      yield* notice('second')

      expect(completed.state).toBe('Completed')
      expect(saved(filename, id)).toEqual(completed)
    }),
  ))

test('upgrades an existing catalog before the first event and wakes a completed thread from a separate writer', () =>
  run(
    Effect.gen(function* () {
      const { catalog, filename, thread } = yield* startProject
      const id = yield* catalog.create(thread)

      {
        using db = new Database(filename)

        db.run('DROP TRIGGER raise_thread')

        db.run('ALTER TABLE threads DROP COLUMN lifecycle')
      }

      yield* Layer.build(threadCatalogLayer(filename))

      {
        using db = new Database(filename, { readonly: true })

        expect(db.query('SELECT lifecycle FROM threads').get()).toEqual({ lifecycle: null })
      }

      yield* Layer.build(ThreadStore.sqlite(filename))

      yield* TestClock.setTime(110)

      const completed = yield* makeThreadLifecycle(filename, yield* makeThreadAuthority).change(
        complete(id),
      )

      expect(completed).toMatchObject({ state: 'Completed', reason: 'Manual', at: 110 })

      using external = new Database(filename)

      const append = () =>
        external.run(
          'INSERT INTO thread_events(thread_id, sequence, payload, recorded_at) VALUES (?, 1, ?, 125)',
          [id, JSON.stringify(queued)],
        )

      external.run('BEGIN')

      append()

      external.run('ROLLBACK')

      expect(saved(filename, id)).toEqual(completed)

      append()

      const active = saved(filename, id)

      expect(active).toEqual({
        state: 'Active',
        revision: expect.any(String),
        at: 125,
        never: false,
      })

      expect(active.revision).not.toBe(completed.revision)
    }),
  ))

test('upgrades a catalog with existing history before any lifecycle command and preserves its revision', () =>
  run(
    Effect.gen(function* () {
      const { catalog, filename, id, store } = yield* fixture
      const lifecycle = JSON.stringify({ state: 'Active', at: 10, revision: 'prior' })

      yield* store.appendBatch(id, [accepted, ended])

      using db = new Database(filename)

      db.run('DROP TRIGGER IF EXISTS touch_thread_lifecycle')

      db.run('ALTER TABLE threads DROP COLUMN lifecycle_touched_at')

      db.run('UPDATE threads SET lifecycle = ?', [lifecycle])

      yield* Layer.build(threadCatalogLayer(filename))

      const row = () => db.query('SELECT lifecycle, lifecycle_touched_at FROM threads').get()

      expect(row()).toEqual({ lifecycle, lifecycle_touched_at: null })

      yield* catalog.markRead(id, 2)

      expect(row()).toEqual({ lifecycle, lifecycle_touched_at: expect.any(Number) })
    }),
  ))

test('refuses startup and removed project writes and invalidates an old wake after rescheduling', () =>
  run(
    Effect.gen(function* () {
      const { catalog, filename, thread, reserve } = yield* startProject
      const { id } = yield* reserve
      const { change } = makeThreadLifecycle(filename, yield* makeThreadAuthority)

      yield* Layer.build(ThreadStore.sqlite(filename))

      yield* catalog.create({ ...thread, startId: id })

      const request = { id, sequence: 0, revision: null, change: snooze }

      expect(yield* Effect.flip(change(request))).toMatchObject({ reason: 'OpenRun' })

      yield* catalog.starts.settle(id, null)

      const hidden = yield* change(request)
      const wake = { id, sequence: 0, change: { _tag: 'Wake' } } as const

      const later = yield* change({
        ...request,
        revision: hidden.revision,
        change: { ...snooze, until: 500 },
      })

      expect(yield* Effect.flip(change({ ...wake, revision: hidden.revision }))).toMatchObject({
        reason: 'Busy',
      })

      yield* TestClock.setTime(300)

      const active = yield* change({ ...wake, revision: later.revision })

      expect(active).toEqual({
        state: 'Active',
        at: 300,
        revision: expect.any(String),
        never: false,
      })

      yield* catalog.removeProject(thread.project, 301)

      expect(yield* Effect.flip(change(complete(id, 0, active.revision)))).toMatchObject({
        reason: 'NotFound',
      })

      expect(saved(filename, id)).toEqual(active)
    }),
  ))

test('serializes competing revisions and rejects a stale event sequence after an account change', () =>
  run(
    Effect.gen(function* () {
      const { filename, store, id, change } = yield* fixture

      yield* store.append(id, accepted)

      const request = { id, revision: null, sequence: 1, change: snooze }

      yield* store.append(id, { _tag: 'ProviderAccountChanged', runId })

      expect(yield* Effect.flip(change(request))).toMatchObject({ reason: 'Busy' })

      const race = yield* Effect.all(
        [
          Effect.result(change({ ...request, sequence: 2 })),
          Effect.result(change({ ...request, sequence: 2, change: { ...snooze, until: 400 } })),
        ],
        { concurrency: 'unbounded' },
      )

      const [winners, losers] = Arr.separate(race)

      expect(winners).toEqual([saved(filename, id)])
      expect(losers).toMatchObject([{ reason: 'Busy' }])
    }),
  ))

test('reverses snooze and opt-out across same-run progress but rejects changed revisions, results and input', () =>
  run(
    Effect.gen(function* () {
      const { id, peer, store, change } = yield* fixture

      const item = {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('reply'),
        item: { _tag: 'AssistantText', text: 'Progress' },
      } as const

      const request = { id, revision: null, sequence: 1, change: snooze }

      yield* store.appendBatch(id, [accepted, item])

      expect(yield* Effect.flip(change(complete(id, 1)))).toMatchObject({ reason: 'Busy' })

      const hidden = yield* change(request)

      expect(hidden.state).toBe('Snoozed')

      yield* store.append(id, item)

      const wake = { ...request, revision: hidden.revision, change: { _tag: 'Wake' } } as const
      const active = yield* change(wake)

      expect(active.state).toBe('Active')

      yield* store.append(id, item)

      const restored = yield* change({ ...request, revision: active.revision })

      expect(restored.state).toBe('Snoozed')
      expect(yield* Effect.flip(change(wake))).toMatchObject({ reason: 'Busy' })

      const opted = yield* change({
        ...request,
        revision: restored.revision,
        change: { _tag: 'Automatic', never: true },
      })

      expect(opted.never).toBe(true)

      yield* store.append(id, item)

      const inherited = yield* change({
        ...request,
        revision: opted.revision,
        change: { _tag: 'Automatic', never: false },
      })

      expect(inherited).toMatchObject({ state: 'Snoozed', never: false })

      yield* store.append(id, ended)

      expect(yield* Effect.flip(change({ ...wake, revision: inherited.revision }))).toMatchObject({
        reason: 'Busy',
      })

      const interrupted = yield* peer()

      yield* store.appendBatch(interrupted, [
        accepted,
        item,
        { ...queued, inputId: InputId.make('more') },
        item,
      ])

      expect(yield* Effect.flip(change({ ...request, id: interrupted }))).toMatchObject({
        reason: 'Busy',
      })
    }),
  ))

test('only a newly acknowledged terminal result, unpin or restore refreshes inactivity without changing lifecycle', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, store, catalog, change } = yield* fixture

      const before = yield* change({
        id,
        revision: null,
        sequence: 0,
        change: { _tag: 'Automatic', never: false },
      })

      using db = new Database(filename)

      const touched = () =>
        db.query('SELECT lifecycle_touched_at FROM threads WHERE id = ?').get(id)

      const reset = () => db.run('UPDATE threads SET lifecycle_touched_at = 12 WHERE id = ?', [id])

      yield* store.append(id, accepted)

      yield* catalog.markRead(id, 1)

      expect(touched()).toEqual({ lifecycle_touched_at: null })

      yield* store.append(id, ended)

      yield* catalog.markRead(id, 2)

      expect(touched()).toEqual({ lifecycle_touched_at: expect.any(Number) })

      reset()

      yield* catalog.markRead(id, 2)

      yield* catalog.organization.pin(id, 30)

      expect(touched()).toEqual({ lifecycle_touched_at: 12 })

      yield* catalog.organization.pin(id, null)

      expect(touched()).not.toEqual({ lifecycle_touched_at: 12 })

      reset()

      yield* catalog.archives.archive(id, 35)

      expect(touched()).toEqual({ lifecycle_touched_at: 12 })

      yield* catalog.archives.unarchive(id)

      expect(touched()).not.toEqual({ lifecycle_touched_at: 12 })
      expect(saved(filename, id)).toEqual(before)
    }),
  ))

test('snoozes running work without waking on progress and surfaces questions, pauses and failures', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, store, change } = yield* fixture

      yield* store.append(id, accepted)

      expect(yield* Effect.flip(change(complete(id, 1)))).toMatchObject({ reason: 'OpenRun' })

      const hidden = yield* change({ id, sequence: 1, revision: null, change: snooze })

      yield* store.append(id, { _tag: 'ProviderAccountChanged', runId })

      expect(saved(filename, id)).toEqual(hidden)

      yield* store.append(id, {
        _tag: 'QuestionAsked',
        runId,
        toolCallId,
        questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
      })

      const active = saved(filename, id)

      expect(active.state).toBe('Active')

      expect(
        yield* Effect.flip(change({ id, sequence: 3, revision: active.revision, change: snooze })),
      ).toMatchObject({ reason: 'OpenRun' })

      yield* store.append(id, {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId,
        inputId,
        text: 'Here',
      })

      expect(
        yield* Effect.flip(change({ id, sequence: 3, revision: active.revision, change: snooze })),
      ).toMatchObject({ reason: 'Busy' })

      yield* change({ id, sequence: 4, revision: active.revision, change: snooze })

      yield* store.append(id, { _tag: 'RunPaused', runId, ...failure })

      const paused = saved(filename, id)

      expect(paused.state).toBe('Active')

      expect(yield* Effect.flip(change(complete(id, 5, paused.revision)))).toMatchObject({
        reason: 'OpenRun',
      })

      yield* change({ id, sequence: 5, revision: paused.revision, change: snooze })

      yield* store.append(id, { ...ended, failure })

      expect(saved(filename, id).state).toBe('Active')
    }),
  ))

test('records an interruption on snooze only when no owner is running the thread', () =>
  run(
    Effect.gen(function* () {
      const { authority, id, peer, store, change } = yield* fixture
      const stopped = yield* peer()
      const request = { sequence: 1, revision: null, change: snooze }

      yield* store.append(id, accepted)

      yield* store.append(stopped, accepted)

      const live = yield* authority.withOwnership(id, (owner) =>
        owner.trackRun(change({ ...request, id })),
      )

      const interrupted = yield* authority.withOwnership(stopped, () =>
        change({ ...request, id: stopped }),
      )

      expect(live).not.toHaveProperty('interruptedSequence')
      expect(interrupted).toHaveProperty('interruptedSequence', 1)
    }),
  ))

test('wakes on success only when requested, including through a server writer', () =>
  run(
    Effect.gen(function* () {
      const { catalog, filename, thread } = yield* startProject
      const id = yield* catalog.create(thread)
      const { change } = makeThreadLifecycle(filename, yield* makeThreadAuthority)

      yield* Effect.gen(function* () {
        const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

        yield* store.append(id, accepted)

        const hidden = yield* change({ id, sequence: 1, revision: null, change: snooze })

        yield* store.append(id, ended)

        expect(saved(filename, id)).toEqual(hidden)

        yield* store.append(id, { ...accepted, inputId: InputId.make('next') })

        const active = saved(filename, id)

        expect(active.state).toBe('Active')

        yield* change({
          id,
          sequence: 3,
          revision: active.revision,
          change: { ...snooze, wakeOnResult: true },
        })

        yield* store.append(id, ended)

        expect(saved(filename, id).state).toBe('Active')
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(filename)))
    }),
  ))

test('expires once at the deadline, preserving opt-out and leaving archived and indefinite snoozes alone', () =>
  run(
    Effect.gen(function* () {
      const { authority, filename, catalog, id, peer, change, wakeDue } = yield* fixture
      const other = yield* peer()
      const archived = yield* peer()
      const timed = { ...snooze, until: 200 }

      yield* TestClock.setTime(100)

      expect(
        yield* Effect.flip(
          change({ id, sequence: 0, revision: null, change: { ...snooze, until: 100 } }),
        ),
      ).toMatchObject({ reason: 'InvalidSettings' })

      const opted = yield* change({
        id,
        sequence: 0,
        revision: null,
        change: { _tag: 'Automatic', never: true },
      })

      expect(
        yield* Effect.flip(change(complete(id, 0, opted.revision), { reason: 'Inactivity' })),
      ).toMatchObject({ reason: 'Busy' })

      const hidden = yield* change({ id, sequence: 0, revision: opted.revision, change: timed })
      const indefinite = yield* change({ id: other, sequence: 0, revision: null, change: snooze })
      const prior = yield* change({ id: archived, sequence: 0, revision: null, change: timed })

      yield* catalog.archives.archive(archived, 101)

      yield* TestClock.setTime(199)

      expect(yield* wakeDue()).toEqual([])

      yield* TestClock.setTime(200)

      expect(yield* makeThreadLifecycle(filename, authority).wakeDue()).toEqual([id])
      expect(yield* wakeDue()).toEqual([])

      expect(saved(filename, id)).toEqual({
        state: 'Active',
        never: true,
        at: 200,
        revision: expect.any(String),
      })

      expect(saved(filename, id).revision).not.toBe(hidden.revision)
      expect(saved(filename, other)).toEqual(indefinite)

      expect(yield* Effect.flip(change(complete(archived, 0, prior.revision)))).toMatchObject({
        reason: 'Archived',
      })

      yield* catalog.archives.unarchive(archived)

      expect(saved(filename, archived)).toEqual(prior)
      expect(yield* wakeDue()).toEqual([archived])
    }),
  ))
