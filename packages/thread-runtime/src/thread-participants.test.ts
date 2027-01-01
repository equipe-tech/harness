import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Option } from 'effect'

import { fixture, queued } from './thread-lifecycle.fixture.ts'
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

test('upgrades an existing catalog and rolls back placement when saving the link fails', () =>
  runScenario(
    Effect.gen(function* () {
      const { filename, thread, catalog } = yield* startProject
      const conversation = yield* catalog.create(thread)
      const request = participant(conversation)
      using db = new Database(filename)

      db.exec(`
        DROP TRIGGER forget_thread_participants;
        DROP TABLE thread_participants;
        DROP TABLE retired_participants;
      `)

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

      const place = upgraded.participants.place(request, placement)

      expect(yield* Effect.flip(place)).toMatchObject({
        _tag: 'ThreadCatalogError',
        operation: 'create',
      })

      expect(yield* catalog.find(first)).toEqual(Option.none())

      db.exec('DROP TRIGGER reject_link')

      expect(yield* place).toBe(true)
      expect(yield* place).toBe(false)

      expect(db.query('SELECT conversation, participant FROM thread_participants').all()).toEqual([
        { conversation, participant: first },
      ])

      expect(db.query('SELECT target FROM coordination_starts').all()).toEqual([])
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
      expect(yield* catalog.find(first)).toEqual(Option.none())
    }),
  ))

test('refuses an unfinished conversation, existing threads, reserved IDs and orphan history', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, id, store } = yield* fixture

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
      expect(yield* catalog.find(third)).toEqual(Option.none())
    }),
  ))

test('retains archived links but reports NotFound after restart when either endpoint was deleted', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, id } = yield* fixture
      const { participants, archives, deletions } = catalog
      const incoming = participant(id)
      const outgoing = participant(first, second)

      yield* participants.place(incoming, placement)

      yield* participants.place(outgoing, placement)

      yield* participants.place(participant(id, third), placement)

      yield* archives.archive(first, 10)

      using db = new Database(filename, { readonly: true })

      const links = db.query(
        'SELECT conversation, participant FROM thread_participants ORDER BY participant',
      )

      expect(links.all()).toEqual([
        { conversation: id, participant: first },
        { conversation: first, participant: second },
        { conversation: id, participant: third },
      ])

      expect(yield* deletions.remove(first, [{ id: first, sequence: 0 }], null)).toEqual([first])
      expect(links.all()).toEqual([{ conversation: id, participant: third }])

      const reopened = Context.get(yield* Layer.build(threadCatalogLayer(filename)), ThreadCatalog)
      const { prepare, place } = reopened.participants
      const retired = { cause: { _tag: 'WorkspaceError', reason: 'NotFound' } }

      for (const request of [incoming, outgoing, participant(id, second)]) {
        expect(yield* Effect.flip(prepare(request))).toMatchObject(retired)
        expect(yield* Effect.flip(place(request, placement))).toMatchObject(retired)
      }

      expect(yield* Effect.flip(prepare(participant(second, third)))).toMatchObject(conflict)
      expect(yield* reopened.find(first)).toEqual(Option.none())
      expect(links.all()).toEqual([{ conversation: id, participant: third }])

      yield* deletions.remove(id, [{ id, sequence: 0 }], null)

      expect(links.all()).toEqual([])

      for (const survivor of [second, third]) {
        expect(yield* catalog.find(survivor)).toMatchObject({
          _tag: 'Some',
          value: { coordinator: null, archivedAt: null },
        })
      }
    }),
  ))
