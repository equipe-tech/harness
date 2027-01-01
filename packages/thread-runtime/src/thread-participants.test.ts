import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { threadReference } from '@harness/contracts/mention'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Context, Effect, Layer, Option } from 'effect'

import { accepted, ended, fixture, queued, runId } from './thread-lifecycle.fixture.ts'
import { threadReferences } from './thread-references.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

const first = ThreadId.make('0282768a-00d7-4394-a2b1-e946ab29dcaa')
const second = ThreadId.make('0321bace-ceb8-41c6-abb2-56b29505ec02')
const third = ThreadId.make('75cb4173-1793-432f-b65e-ee2649cf2d80')

const participant = (conversation: ThreadId, id = first) => ({
  conversation,
  id,
  title: 'Reviewer',
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
})

const placement = { cwd: '/project', project: '/project', systemPrompt: 'Current instructions.' }
const conflict = { cause: { _tag: 'WorkspaceError', reason: 'InvalidInput' } }

const beforeParticipants = (db: Database) =>
  db.exec(`
    DROP TRIGGER forget_thread_participants;
    DROP TABLE thread_participants;
    DROP TABLE retired_participants;
    DROP TABLE participant_creations;
    ALTER TABLE threads DROP COLUMN shared_branch_owner;
    ALTER TABLE threads DROP COLUMN shared_branch_token;
  `)

test('upgrades a pre-participant worktree and rolls back placement when saving the link fails', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, thread, catalog } = yield* startProject

      const conversation = yield* catalog.create({
        ...thread,
        cwd: '/worktree',
        automaticBranch: { branch: 'review', head: 'saved-head', token: 'allocation' },
      })

      const request = participant(conversation)
      using db = new Database(filename)

      beforeParticipants(db)

      const services = yield* Layer.build(
        threadCatalogLayer(filename, 'Resident').pipe(
          Layer.provide(residentDatabaseWorkers(filename)),
        ),
      )

      const upgraded = Context.get(services, ThreadCatalog)

      db.exec(`
        CREATE TRIGGER reject_link BEFORE INSERT ON thread_participants
        BEGIN SELECT RAISE(ABORT, 'Link unavailable'); END;
      `)

      const place = upgraded.participants.place(request, { ...placement, cwd: '/worktree' })

      expect(yield* Effect.flip(place)).toMatchObject({
        _tag: 'ThreadCatalogError',
        operation: 'create',
      })

      expect(db.query('SELECT id FROM threads').all()).toEqual([{ id: conversation }])
      expect(db.query('SELECT creation_key FROM participant_creations').all()).toEqual([])

      db.exec('DROP TRIGGER reject_link')

      const { id, created } = yield* place

      expect(created).toBe(true)
      expect(yield* place).toEqual({ id, created: false })

      const allocation = Option.getOrThrow(yield* upgraded.branches.find('/worktree'))

      expect(yield* upgraded.branches.sharesCheckout(id, allocation)).toBe(true)

      expect(db.query('SELECT conversation, participant FROM thread_participants').all()).toEqual([
        { conversation, participant: id },
      ])

      expect(db.query('SELECT target FROM coordination_starts').all()).toEqual([])
    }),
  ))

test('rebuilds the original client key for a live participant without creating a duplicate', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, id } = yield* fixture
      const request = participant(id)
      const { id: live } = yield* catalog.participants.place(request, placement)
      using db = new Database(filename)

      db.exec('DROP TABLE participant_creations')

      const repaired = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const { place } = repaired.participants

      expect(yield* place(request, placement)).toEqual({ id: live, created: false })
      expect(yield* Effect.flip(place(participant(id, live), placement))).toMatchObject(conflict)

      expect(db.query('SELECT * FROM participant_creations').all()).toEqual([
        { creation_key: first, participant: live },
      ])

      expect(db.query('SELECT participant FROM thread_participants').all()).toEqual([
        { participant: live },
      ])
    }),
  ))

test('a retired client key stays consumed after losing the creation table', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, id } = yield* fixture
      const request = participant(id)
      const { id: retired } = yield* catalog.participants.place(request, placement)

      yield* catalog.deletions.remove(retired, [{ id: retired, sequence: 0 }], null)

      using db = new Database(filename)

      db.exec('DROP TABLE participant_creations')

      const repaired = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const result = yield* repaired.participants.place(request, placement).pipe(Effect.result)

      expect(result).toMatchObject({ _tag: 'Failure', failure: { cause: { reason: 'NotFound' } } })
      expect(db.query('SELECT id FROM threads').all()).toEqual([{ id }])

      expect(db.query('SELECT * FROM participant_creations').all()).toEqual([
        { creation_key: first, participant: retired },
      ])
    }),
  ))

const beforeRepairableKeys = Effect.gen(function* () {
  const { catalog, filename, id } = yield* fixture
  const { id: live } = yield* catalog.participants.place(participant(id), placement)
  const { id: retired } = yield* catalog.participants.place(participant(id, second), placement)

  yield* catalog.deletions.remove(retired, [{ id: retired, sequence: 0 }], null)

  using db = new Database(filename)

  db.exec(`
    DROP TRIGGER forget_thread_participants;
    DROP INDEX thread_participants_by_creation;
    DROP INDEX retired_participants_by_creation;
    ALTER TABLE thread_participants DROP COLUMN creation_key;
    ALTER TABLE retired_participants DROP COLUMN creation_key;
    CREATE TRIGGER forget_thread_participants AFTER DELETE ON threads
    BEGIN
      INSERT INTO retired_participants (participant) SELECT participant FROM thread_participants
        WHERE conversation = OLD.id OR participant = OLD.id;
      DELETE FROM thread_participants WHERE conversation = OLD.id OR participant = OLD.id;
    END;
  `)

  return { filename, id, live, retired }
})

test('preserves live and retired creation keys when upgrading existing participant links', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, id, live } = yield* beforeRepairableKeys
      using db = new Database(filename)

      const upgraded = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)

      const added = yield* upgraded.participants.place(participant(id, third), placement)

      expect(added.created).toBe(true)

      yield* upgraded.deletions.remove(added.id, [{ id: added.id, sequence: 0 }], null)

      db.exec('DROP TABLE participant_creations')

      const repaired = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const { place } = repaired.participants

      expect(yield* place(participant(id), placement)).toEqual({ id: live, created: false })

      for (const key of [second, third]) {
        expect(yield* Effect.flip(place(participant(id, key), placement))).toMatchObject({
          cause: { reason: 'NotFound' },
        })
      }
    }),
  ))

test('keeps legacy confirmations but rejects new keys when original mappings cannot be proven', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, id, live, retired } = yield* beforeRepairableKeys
      using db = new Database(filename)

      db.exec('DROP TABLE participant_creations')

      const upgraded = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const { place } = upgraded.participants

      expect(yield* place(participant(id, live), placement)).toEqual({ id: live, created: false })

      expect(yield* Effect.flip(place(participant(id, retired), placement))).toMatchObject({
        cause: { reason: 'NotFound' },
      })

      for (const key of [first, second, third]) {
        expect(yield* Effect.flip(place(participant(id, key), placement))).toMatchObject({
          cause: { reason: 'Unavailable' },
        })
      }
    }),
  ))

test('missing creation rows never release live or retired keys', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, id } = yield* fixture
      const { place } = catalog.participants
      const { id: live } = yield* place(participant(id), placement)
      const { id: retired } = yield* place(participant(id, second), placement)

      yield* catalog.deletions.remove(retired, [{ id: retired, sequence: 0 }], null)

      using db = new Database(filename)

      db.exec('DELETE FROM participant_creations')

      expect(yield* place(participant(id), placement)).toEqual({ id: live, created: false })

      expect(yield* Effect.flip(place(participant(id, second), placement))).toMatchObject({
        cause: { reason: 'NotFound' },
      })
    }),
  ))

test('keeps a pre-upgrade reference to a deleted thread from reading a new participant', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, id, filename, peer, store } = yield* fixture
      const deleted = yield* peer()
      const caller = yield* peer()
      const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))
      const access = references.access(caller, runId)
      const read = store.readLog(deleted, {}, access)
      using db = new Database(filename)

      beforeParticipants(db)

      yield* store.appendBatch(deleted, [queued, accepted, ended])

      yield* store.appendBatch(caller, [{ ...queued, text: threadReference(deleted) }, accepted])

      expect(yield* read).toMatchObject([{ text: 'Next' }, { _tag: 'InputAccepted' }])

      yield* catalog.deletions.remove(deleted, yield* catalog.deletions.snapshot(deleted), null)

      const upgraded = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const request = participant(id, deleted)

      const { id: reviewer } = yield* upgraded.participants.place(request, placement)

      yield* store.appendBatch(reviewer, [{ ...queued, text: 'Private review' }, accepted, ended])

      expect(yield* read.pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'ToolFailure' },
      })

      expect(yield* store.readLog(reviewer, {}, access).pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'ToolFailure' },
      })

      expect(reviewer).not.toBe(deleted)
      expect(yield* upgraded.find(deleted)).toEqual(Option.none())
    }),
  ))

test('rejects a replacement managed allocation between verification and placement', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, thread, filename } = yield* startProject
      const cwd = '/worktree'

      const owner = yield* catalog.create({
        ...thread,
        cwd,
        automaticBranch: { branch: 'review', head: 'saved-head', token: 'allocation' },
      })

      const conversation = yield* catalog.create({ ...thread, cwd, origin: undefined })
      const allocation = Option.getOrThrow(yield* catalog.branches.find(cwd))
      const verified = { ...placement, cwd, allocation }
      using db = new Database(filename)

      db.run("UPDATE automatic_branches SET token = 'replacement' WHERE owner = ?", [owner])

      const place = catalog.participants.place(participant(conversation), verified)

      expect(yield* place.pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: { cause: { reason: 'WorktreeConflict' } },
      })

      expect(db.query('SELECT participant FROM thread_participants').all()).toEqual([])
    }),
  ))

test('rechecks the checkout, project and writable coordinator before saving a participant', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, id, filename } = yield* fixture
      const request = participant(id)
      const place = catalog.participants.place(request, placement)
      using db = new Database(filename)

      expect(yield* catalog.participants.prepare(request)).toMatchObject({ _tag: 'New' })

      for (const [change, reason] of [
        ["cwd = '/other'", 'InvalidSettings'],
        ["project = '/other'", 'InvalidSettings'],
        ["coordinator = 'parent'", 'WorkerThread'],
        ['archived_at = 123', 'Archived'],
        ['read_only = 1', 'ReadOnly'],
      ] as const) {
        db.run(`UPDATE threads SET ${change} WHERE id = ?`, [id])

        expect(yield* Effect.flip(place)).toMatchObject({
          cause: { _tag: 'WorkspaceError', reason },
        })

        db.run(
          `UPDATE threads SET cwd = '/project', project = '/project', coordinator = NULL,
          archived_at = NULL, read_only = 0 WHERE id = ?`,
          [id],
        )
      }

      yield* catalog.removeProject('/project', 1)

      expect(yield* Effect.flip(place)).toMatchObject({ cause: { reason: 'Unauthorized' } })
      expect(db.query('SELECT id FROM threads').all()).toEqual([{ id }])
    }),
  ))

test('refuses an unfinished conversation, existing threads, reserved IDs and orphan history', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, id, store, filename } = yield* fixture

      const input = {
        project: '/project',
        inputId: InputId.make('pending'),
        text: 'Start',
        checkout: { _tag: 'Current' },
        model: 'fixture',
        thinking: 'low',
        speed: 'standard',
      } as const

      const pending = yield* catalog.starts
        .reserve(input)
        .pipe(Effect.filterOrFail((start) => start._tag === 'Start'))

      yield* catalog.starts.reserveAgent(first, { ...input, inputId: InputId.make('agent') })

      yield* store.appendBatch(second, [queued])

      for (const target of [id, pending.id, first, second]) {
        const place = catalog.participants.place(participant(id, target), placement)

        expect(yield* Effect.flip(place)).toMatchObject(conflict)
      }

      yield* catalog.create({
        ...placement,
        model: 'fixture',
        thinking: 'low',
        speed: 'standard',
        startId: pending.id,
        origin: input.inputId,
      })

      const fromStart = catalog.participants.place(participant(pending.id, third), placement)

      expect(yield* Effect.flip(fromStart)).toMatchObject({ cause: { reason: 'Busy' } })

      using db = new Database(filename, { readonly: true })

      expect(db.query('SELECT participant FROM thread_participants').all()).toEqual([])
    }),
  ))

test('never confirms or recreates a consumed addition missing its endpoint or link', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, id } = yield* fixture
      const { participants } = catalog
      const request = participant(id)
      const place = participants.place(request, placement)
      const missing = { cause: { reason: 'NotFound' } }
      using db = new Database(filename)

      yield* place

      db.exec(`
        DROP TRIGGER forget_thread_participants;
        DELETE FROM threads WHERE id IN (SELECT participant FROM thread_participants);
      `)

      expect(yield* Effect.flip(participants.prepare(request))).toMatchObject(missing)

      db.exec('DELETE FROM thread_participants')

      expect(yield* Effect.flip(place)).toMatchObject(missing)
      expect(db.query('SELECT id FROM threads').all()).toEqual([{ id }])
    }),
  ))

test('retains archived links but reports NotFound after restart when either endpoint was deleted', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, id } = yield* fixture
      const { participants, archives, deletions } = catalog
      const incoming = participant(id)
      const { id: reviewer } = yield* participants.place(incoming, placement)
      const outgoing = participant(reviewer, second)
      const { id: nested } = yield* participants.place(outgoing, placement)
      const { id: peer } = yield* participants.place(participant(id, third), placement)

      yield* archives.archive(reviewer, 10)

      expect(yield* participants.place(outgoing, placement)).toEqual({ id: nested, created: false })

      using db = new Database(filename, { readonly: true })

      const links = db.query(
        'SELECT conversation, participant FROM thread_participants ORDER BY creation_key',
      )

      expect(links.all()).toEqual([
        { conversation: id, participant: reviewer },
        { conversation: reviewer, participant: nested },
        { conversation: id, participant: peer },
      ])

      expect(yield* deletions.remove(reviewer, [{ id: reviewer, sequence: 0 }], null)).toEqual([
        reviewer,
      ])

      expect(links.all()).toEqual([{ conversation: id, participant: peer }])

      const reopened = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const { prepare, place } = reopened.participants
      const retired = { cause: { _tag: 'WorkspaceError', reason: 'NotFound' } }

      for (const request of [incoming, outgoing, participant(id, second)]) {
        expect(yield* Effect.flip(prepare(request))).toMatchObject(retired)
        expect(yield* Effect.flip(place(request, placement))).toMatchObject(retired)
      }

      expect(yield* Effect.flip(prepare(participant(nested, third)))).toMatchObject(conflict)
      expect(yield* reopened.find(reviewer)).toEqual(Option.none())
      expect(links.all()).toEqual([{ conversation: id, participant: peer }])

      yield* deletions.remove(id, [{ id, sequence: 0 }], null)

      expect(links.all()).toEqual([])

      for (const survivor of [nested, peer]) {
        expect(yield* catalog.find(survivor)).toMatchObject({
          _tag: 'Some',
          value: { coordinator: null, archivedAt: null },
        })
      }
    }),
  ))
