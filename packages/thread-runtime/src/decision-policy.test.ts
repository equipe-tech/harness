import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { accepted, ended, fixture, queued, run } from './thread-lifecycle.fixture.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'

const observer = { enabled: true, model: 'observer', thinking: 'low' }
const project = '/project'

test('one workspace choice covers new projects without reading inputs queued while their memory was off', () =>
  run(
    Effect.gen(function* () {
      const { id, store, catalog, peer } = yield* fixture
      const { decisions, memory } = catalog

      yield* decisions.configure({ version: 'initial', observer })

      const other = yield* catalog.create({
        cwd: '/second',
        model: 'writer',
        thinking: 'high',
        speed: 'standard',
        systemPrompt: '',
      })

      const disabled = yield* memory.update({
        project,
        version: 'initial',
        change: { _tag: 'Configure', policy: { ...privateMemory, enabled: false } },
      })

      yield* store.append(id, queued)

      yield* store.appendBatch(other, [queued, accepted])

      const finish = (thread: typeof id) =>
        store.append(thread, ended).pipe(Effect.filterOrFail((event) => event._tag === 'RunEnded'))

      const active = yield* decisions.observation(other, yield* finish(other))

      expect(active).toMatchObject({
        project: '/second',
        observer,
        messages: [{ sequence: 2, text: 'Next' }],
      })

      yield* TestClock.setTime(10)

      yield* memory.update({
        project,
        version: disabled.version,
        change: { _tag: 'Configure', policy: privateMemory },
      })

      yield* store.append(id, accepted)

      expect(yield* decisions.observation(id, yield* finish(id))).toBeUndefined()

      const fresh = yield* peer()

      yield* store.appendBatch(fresh, [queued, accepted])

      expect(yield* decisions.observation(fresh, yield* finish(fresh))).toMatchObject({
        observer,
        messages: [{ sequence: 2, text: 'Next' }],
      })
    }),
  ))

test('upgrading never treats a project opt-in as global consent and preserves its decisions and next number', () =>
  run(
    Effect.gen(function* () {
      const { filename, id } = yield* fixture

      {
        using db = new Database(filename)

        db.exec(`
          DROP TABLE decision_projects;
          CREATE TABLE decision_settings (
            project TEXT PRIMARY KEY, version TEXT, enabled INTEGER, model TEXT,
            thinking TEXT, since INTEGER, next_number INTEGER
          );
          INSERT INTO decision_settings VALUES ('/project','previous',1,'other','high',0,7);
          INSERT INTO project_decisions (project,number,choice,created_at)
            VALUES ('/project',2,'Keep the older choice.',0);
        `)
      }

      const { decisions } = yield* ThreadCatalog.pipe(Effect.provide(threadCatalogLayer(filename)))
      const scope = { project, thread: id }

      expect((yield* decisions.settings).observer.enabled).toBe(false)
      expect((yield* decisions.read(scope)).decisions).toEqual([])

      yield* decisions.configure({ version: 'initial', observer })

      const current = yield* decisions.read(scope)

      expect(current.decisions).toMatchObject([{ number: 2, choice: 'Keep the older choice.' }])

      const updated = yield* decisions.update({
        ...scope,
        version: current.version,
        change: {
          _tag: 'Replace',
          number: 2,
          text: { choice: 'Use the new choice.', instead: null, why: null },
        },
      })

      expect(updated.decisions).toMatchObject([
        { number: 7, replaces: 2 },
        { number: 2, retired: true },
      ])
    }),
  ))

test('an older decision table gains its missing columns once and keeps its rows', () =>
  run(
    Effect.gen(function* () {
      const { filename, id } = yield* fixture
      const scope = { project, thread: id }

      {
        using db = new Database(filename)

        db.exec(`
          ALTER TABLE project_decisions DROP COLUMN applies_when;
          ALTER TABLE project_decisions DROP COLUMN notify_origin;
          INSERT INTO project_decisions (project,number,choice,instead,why,replaces,retired,created_at)
            VALUES ('/project',1,'Use feet.',NULL,NULL,NULL,1,3),
              ('/project',2,'Use metres.','feet','One unit',1,0,4);
        `)
      }

      const reopened = ThreadCatalog.pipe(Effect.provide(threadCatalogLayer(filename)))
      const { decisions } = yield* reopened

      yield* decisions.configure({ version: 'initial', observer })

      const kept = [
        {
          number: 2,
          choice: 'Use metres.',
          instead: 'feet',
          why: 'One unit',
          appliesWhen: null,
          replaces: 1,
          retired: false,
          source: null,
          at: 4,
        },
        {
          number: 1,
          choice: 'Use feet.',
          instead: null,
          why: null,
          appliesWhen: null,
          replaces: null,
          retired: true,
          source: null,
          at: 3,
        },
      ]

      expect((yield* decisions.read(scope)).decisions).toEqual(kept)
      expect((yield* (yield* reopened).decisions.read(scope)).decisions).toEqual(kept)

      using db = new Database(filename, { readonly: true })

      expect(db.query('SELECT notify_origin FROM project_decisions').all()).toEqual([
        { notify_origin: 0 },
        { notify_origin: 0 },
      ])
    }),
  ))

test('a message whose run waits for background work is reviewed once, when that work ends', () =>
  run(
    Effect.gen(function* () {
      const { id, store, catalog } = yield* fixture
      const { decisions } = catalog

      yield* decisions.configure({ version: 'initial', observer })

      const turn = (key: string, continuation: boolean, waiting: boolean) => {
        const input = InputId.make(key)
        const run = RunId.make(key)
        const waits = [{ id: 1, runId: run }] as const

        return store
          .appendBatch(id, [
            { ...queued, ...(continuation && { continuation }), inputId: input },
            { _tag: 'InputAccepted', inputId: input, runId: run },
            { _tag: 'RunEnded', runId: run, ...(waiting && { waits }) },
          ])
          .pipe(
            Effect.map((events) => events.at(-1)),
            Effect.filterOrFail((event) => event?._tag === 'RunEnded'),
          )
      }

      yield* turn('asked', false, true)

      for (const key of ['one', 'two', 'three', 'four', 'five']) {
        yield* turn(key, true, true)
      }

      const finished = yield* turn('six', true, false)

      expect((yield* decisions.observation(id, finished))?.messages).toEqual([
        { sequence: 2, text: 'Next', questions: [] },
      ])

      const later = yield* turn('seven', true, false)

      expect(yield* decisions.observation(id, later)).toBeUndefined()
    }),
  ))

test('a review that ends after its thread was deleted keeps its tokens but no link to the thread', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, catalog } = yield* fixture

      const review = (key: string, thread: ThreadId) =>
        catalog.decisions.observed({
          id: key,
          thread,
          project,
          model: 'observer',
          thinking: 'low',
          outcome: 'Nothing',
          askedAt: 0,
          at: 1,
          duration: 1,
          usage: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0 },
        })

      yield* review('kept', id)

      yield* review('late', ThreadId.make('deleted'))

      using db = new Database(filename, { readonly: true })

      expect(
        db.query('SELECT id, thread_id AS thread, input FROM decision_observations').all(),
      ).toEqual([
        { id: 'kept', thread: id, input: 9 },
        { id: 'late', thread: null, input: 9 },
      ])
    }),
  ))
