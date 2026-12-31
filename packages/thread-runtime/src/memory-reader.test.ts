import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { MemoryReader } from '@harness/agent-loop/context-memory'
import {
  residentDatabaseWorkers,
  serverDatabase,
  threadDatabaseReader,
  threadDatabaseWorkers,
} from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type { MemoryChange, MemoryPolicy, MemoryScope } from '@harness/contracts/memory'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { memoryReader, readThreadMemory } from './memory-reader.ts'
import { accepted, ended, queued } from './thread-lifecycle.fixture.ts'
import { threadReferences } from './thread-references.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { runScenario, startProject } from './thread-starts.fixture.ts'

const project = '/project'
const source = ThreadId.make('source')
const worker = ThreadId.make('worker')

const memoryChanges = (memory: (typeof ThreadCatalog.Service)['memory']) => {
  const update = (project: MemoryScope, change: MemoryChange) =>
    Effect.flatMap(memory.read(project), ({ version }) =>
      memory.update({ project, version, change }),
    )

  return {
    configure: (scope: MemoryScope, policy: MemoryPolicy) =>
      update(scope, { _tag: 'Configure', policy }),
    save: (scope: MemoryScope, topic: string) =>
      update(scope, {
        _tag: 'Save',
        id: null,
        note: { kind: 'Preference', topic, text: `${topic} text`, source: null },
      }),
  }
}

const tracedDatabaseWorker = (requests: Array<string>) => {
  class Reader extends Worker {
    override postMessage(message: { readonly _tag: string }) {
      requests.push(message._tag)

      super.postMessage(message)
    }
  }

  return (url: URL, reader: boolean) => (reader ? new Reader(url) : new Worker(url))
}

const setup = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject
  const caller = yield* catalog.create(thread)

  yield* catalog.create({ ...thread, startId: source, origin: InputId.make('source') })

  yield* catalog.prepareWorker(worker, caller)

  const sql = Context.get(yield* Layer.build(threadDatabaseReader(filename)), SqlClient.SqlClient)

  const edit = (statement: string) =>
    Effect.sync(() => {
      using db = new Database(filename)

      db.run(statement)
    })

  const read = (id = caller) => readThreadMemory(sql, id)

  const topics = Effect.map(read(), (saved) =>
    saved?.entries.map(({ scope, topic }) => `${scope} ${topic}`),
  )

  return { caller, catalog, filename, ...memoryChanges(catalog.memory), edit, read, topics }
})

test('each model lookup checks permission and notes in one reader request, without a transaction', () =>
  runScenario(
    Effect.gen(function* () {
      const { caller, filename, save, configure } = yield* setup
      const requests: Array<string> = []

      yield* Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

      const context = yield* Layer.build(
        threadDatabaseReader(filename).pipe(
          Layer.provide(threadDatabaseWorkers(filename, tracedDatabaseWorker(requests))),
        ),
      )

      const check = Effect.fnUntraced(function* (id: ThreadId) {
        const before = requests.length
        const notes = yield* readThreadMemory(Context.get(context, SqlClient.SqlClient), id)

        expect(requests.slice(before)).toEqual(['Query'])

        return notes?.entries.map(({ topic }) => topic)
      })

      expect(yield* check(caller)).toEqual([])

      yield* configure(project, { ...privateMemory, workers: true })

      yield* save(null, 'Tone')

      yield* save(project, 'Dock')

      expect(yield* check(worker)).toEqual(['Dock', 'Tone'])

      yield* configure(project, privateMemory)

      expect(yield* check(worker)).toBeUndefined()
    }),
  ))

test('a broken event source does not retry a model lookup without its visibility check', () =>
  runScenario(
    Effect.gen(function* () {
      const { save, edit, read } = yield* setup

      yield* save(project, 'Dock')

      yield* edit('CREATE VIEW thread_events AS SELECT invalid_column FROM threads')

      expect(yield* read()).toBeUndefined()
    }),
  ))

test('a project without notes still reports its history policy until memory is off or the project is removed', () =>
  runScenario(
    Effect.gen(function* () {
      const { configure, edit, read } = yield* setup

      expect(yield* read()).toEqual({ history: 'Private', entries: [] })
      expect(yield* read(worker)).toBeUndefined()
      expect(yield* read(ThreadId.make('missing'))).toBeUndefined()

      yield* configure(project, { enabled: true, history: 'All', workers: true })

      expect(yield* read()).toEqual({ history: 'All', entries: [] })
      expect(yield* read(worker)).toEqual({ history: 'All', entries: [] })

      yield* configure(project, { enabled: false, history: 'All', workers: true })

      expect(yield* read()).toBeUndefined()
      expect(yield* read(worker)).toBeUndefined()

      yield* configure(project, privateMemory)

      expect(yield* read()).toEqual({ history: 'Private', entries: [] })

      yield* edit('UPDATE projects SET removed_at = 1')

      expect(yield* read()).toBeUndefined()
    }),
  ))

test('workers read standing decisions in their coordinator project without gaining other notes or history', () =>
  runScenario(
    Effect.gen(function* () {
      const { caller, catalog, filename, configure, save, edit, read } = yield* setup
      const isolated = ThreadId.make('isolated')
      const mismatched = ThreadId.make('mismatched')
      const nested = ThreadId.make('nested')
      const store = yield* ThreadStore.pipe(Effect.provide(ThreadStore.sqlite(filename)))
      const references = yield* ThreadReferences.pipe(Effect.provide(threadReferences(filename)))

      yield* TestClock.setTime(10)

      yield* catalog.prepareWorker(isolated, caller, {
        checkout: { project, cwd: '/worktrees/isolated', systemPrompt: '' },
      })

      yield* catalog.prepareWorker(mismatched, caller, {
        checkout: { project: '/other', cwd: '/worktrees/other', systemPrompt: '' },
      })

      yield* catalog.prepareWorker(nested, worker)

      const shared = { ...privateMemory, history: 'All' } as const

      const legacy = yield* configure(project, shared)

      yield* save(null, 'Tone')

      yield* store.appendBatch(source, [queued, accepted, ended])

      yield* edit(`INSERT INTO project_decisions (project,number,choice,instead,why,retired,created_at)
        VALUES ('/project',1,'Round once.','Round each line.','Avoid drift.',0,1),
          ('/project',2,'Retired choice.',NULL,NULL,1,2),('/other',3,'Other choice.',NULL,NULL,0,3)`)

      expect(yield* read(worker)).toBeUndefined()

      const observer = { enabled: true, model: 'observer', thinking: 'low' }
      const settings = yield* catalog.decisions.configure({ version: 'initial', observer })

      yield* edit('ALTER TABLE memory_settings DROP COLUMN access_version')

      yield* Layer.build(threadCatalogLayer(filename))

      expect(yield* catalog.memory.read(project)).toMatchObject({
        version: legacy.version,
        policy: shared,
      })

      const decision = {
        id: 'decision-1',
        scope: 'project',
        kind: 'Decision',
        topic: 'D1',
        text: 'Round once. Instead of: Round each line. Why: Avoid drift.',
        updatedAt: 1,
        source: null,
        available: true,
      } as const

      const workerMemory = {
        history: 'Private' as const,
        entries: [decision],
        workerScope: expect.any(String),
      }

      const beforePrivateNote = yield* read(worker)

      expect(beforePrivateNote).toEqual(workerMemory)

      const saved = yield* save(project, 'Dock')

      expect(saved.version).not.toBe(legacy.version)
      expect(yield* read(worker)).toEqual(beforePrivateNote)
      expect(yield* read(isolated)).toEqual(workerMemory)
      expect(yield* read(mismatched)).toBeUndefined()
      expect(yield* read(nested)).toBeUndefined()

      const sessions = references.list(worker, 5)
      const log = store.readLog(source, { from: 1, through: 1 }, references.access(worker))
      const denied = { _tag: 'Failure', failure: { _tag: 'ToolFailure' } }

      expect([yield* Effect.result(sessions), yield* Effect.result(log)]).toMatchObject([
        denied,
        denied,
      ])

      yield* configure(project, { ...shared, workers: true })

      const granted = yield* read(worker)

      expect(granted).toMatchObject({ history: 'All', workerScope: expect.any(String) })
      expect(granted?.workerScope).not.toBe(beforePrivateNote?.workerScope)
      expect(granted?.entries.map(({ topic }) => topic)).toEqual(['Dock', 'D1', 'Tone'])
      expect(yield* sessions).toMatchObject({ members: [{ thread: source }] })

      expect(yield* log).toMatchObject([{ text: 'Next' }, { _tag: 'InputAccepted' }])

      yield* configure(project, shared)

      const beforeMemoryOff = yield* read(worker)

      expect(beforeMemoryOff).toEqual(workerMemory)
      expect(beforeMemoryOff?.workerScope).not.toBe(beforePrivateNote?.workerScope)

      yield* configure(project, { ...shared, enabled: false })

      expect(yield* read(worker)).toBeUndefined()

      yield* configure(project, shared)

      const restoredMemory = yield* read(worker)

      expect(restoredMemory).toEqual(workerMemory)
      expect(restoredMemory?.workerScope).not.toBe(beforeMemoryOff?.workerScope)

      const off = yield* catalog.decisions.configure({
        version: settings.version,
        observer: { ...observer, enabled: false },
      })

      expect(yield* read(worker)).toBeUndefined()

      yield* catalog.decisions.configure({ version: off.version, observer })

      const restoredExperiment = yield* read(worker)

      expect(restoredExperiment).toEqual(workerMemory)
      expect(restoredExperiment?.workerScope).not.toBe(restoredMemory?.workerScope)

      yield* edit('UPDATE threads SET archived_at = 1 WHERE coordinator IS NULL')

      expect(yield* read(worker)).toBeUndefined()

      yield* edit('UPDATE threads SET archived_at = NULL WHERE coordinator IS NULL')

      expect(yield* read(worker)).toEqual(restoredExperiment)

      yield* catalog.removeProject(project, 2)

      expect(yield* read(worker)).toBeUndefined()
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('personal notes follow their own switch and yield to project notes with the same topic, newest first', () =>
  runScenario(
    Effect.gen(function* () {
      const { configure, save, edit, topics } = yield* setup

      yield* save(null, 'Locale')

      yield* save(null, 'Units')

      yield* save(null, 'Tone')

      expect(yield* topics).toBeArrayOfSize(3)

      yield* save(project, 'ＬＯＣＡＬＥ')

      yield* save(project, 'Dock')

      yield* edit(`UPDATE memory_entries SET updated_at = CASE topic
        WHEN 'Dock' THEN 9 WHEN 'Tone' THEN 8 WHEN 'Units' THEN 2 ELSE 1 END`)

      expect(yield* topics).toEqual([
        'project Dock',
        'project ＬＯＣＡＬＥ',
        'personal Tone',
        'personal Units',
      ])

      yield* configure(null, { ...privateMemory, enabled: false })

      expect(yield* topics).toEqual(['project Dock', 'project ＬＯＣＡＬＥ'])
    }),
  ))

test('notes stay readable before the event history exists, and a linked note waits for its source', () =>
  runScenario(
    Effect.gen(function* () {
      const { catalog, filename, save, edit, read, topics } = yield* setup

      yield* save(project, 'Dock')

      expect(yield* read()).toMatchObject({
        history: 'Private',
        entries: [{ scope: 'project', topic: 'Dock', text: 'Dock text', source: null }],
      })

      yield* edit(`INSERT INTO memory_entries
        (scope, id, kind, topic, identity, content, updated_at, thread_id, sequence, revision)
        VALUES ('/project', 'linked', 'Decision', 'Bay', 'bay', 'Use bay two', 0, 'source', 1, 0)`)

      expect(yield* read()).toBeUndefined()

      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

      expect(yield* topics).toEqual(['project Dock'])

      yield* store.append(source, { _tag: 'RunEnded', runId: RunId.make('run') })

      expect(yield* topics).toEqual(['project Dock', 'project Bay'])

      yield* catalog.archives.archive(source, 1)

      expect(yield* topics).toEqual(['project Dock'])
    }),
  ))

test('resident memoryReader serves warm hits without SQL, invalidates on writes, and skips caching unavailable linked notes', () =>
  runScenario(
    Effect.gen(function* () {
      const { caller, filename } = yield* setup
      const requests: Array<string> = []

      const workers = yield* Layer.build(
        residentDatabaseWorkers(filename, tracedDatabaseWorker(requests)),
      )

      const catalog = Context.get(
        yield* Layer.build(threadCatalogLayer(filename, 'Resident')).pipe(
          Effect.provideContext(workers),
        ),
        ThreadCatalog,
      )

      const { configure, save } = memoryChanges(catalog.memory)

      const store = Context.get(
        yield* Layer.build(ThreadStore.sqlite(filename)).pipe(Effect.provideContext(workers)),
        ThreadStore,
      )

      const read = Context.get(
        yield* Layer.build(memoryReader(filename)).pipe(Effect.provideContext(workers)),
        MemoryReader,
      )

      const database = yield* serverDatabase(filename).pipe(Effect.provideContext(workers))

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const check = Effect.fnUntraced(function* (id: ThreadId) {
        const before = requests.length
        const notes = yield* read(id).pipe(Effect.provideContext(workers))

        return {
          queries: requests.slice(before),
          topics: notes?.entries.map(({ topic }) => topic),
        }
      })

      expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: [] })
      expect(yield* check(caller)).toEqual({ queries: [], topics: [] })
      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: undefined })
      expect(yield* check(worker)).toEqual({ queries: [], topics: undefined })

      yield* configure(project, { ...privateMemory, workers: true })

      yield* save(project, 'Dock')

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: ['Dock'] })
      expect(yield* check(worker)).toEqual({ queries: [], topics: ['Dock'] })

      yield* configure(project, privateMemory)

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: undefined })
      expect(yield* check(worker)).toEqual({ queries: [], topics: undefined })

      yield* database.writer.sql`
        INSERT INTO memory_entries
        (scope, id, kind, topic, identity, content, updated_at, thread_id, sequence, revision)
        VALUES ('/project', 'linked', 'Decision', 'Bay', 'bay', 'Use bay two', 0, 'source', 1, 0)
      `

      expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock'] })
      expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock'] })

      yield* store.append(source, { _tag: 'RunEnded', runId: RunId.make('run') })

      expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock', 'Bay'] })
      expect(yield* check(caller)).toEqual({ queries: [], topics: ['Dock', 'Bay'] })

      yield* database.reader.withTransaction(
        Effect.gen(function* () {
          expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock', 'Bay'] })

          yield* catalog.archives.archive(source, 1)

          expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock', 'Bay'] })
        }),
      )

      expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock'] })
      expect(yield* check(caller)).toEqual({ queries: ['Query'], topics: ['Dock'] })

      yield* database.writer.sql`INSERT INTO project_decisions (project,number,choice,created_at)
        VALUES (${project},1,'Round once.',0)`

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: undefined })

      const observer = { enabled: true, model: 'observer', thinking: 'low' }
      const settings = yield* catalog.decisions.configure({ version: 'initial', observer })

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: ['D1'] })
      expect(yield* check(worker)).toEqual({ queries: [], topics: ['D1'] })

      const scope = { project, thread: caller }
      const { version } = yield* catalog.decisions.read(scope)

      yield* catalog.decisions.update({ ...scope, version, change: { _tag: 'Retire', number: 1 } })

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: [] })

      yield* database.writer.sql`INSERT INTO project_decisions (project,number,choice,created_at)
        VALUES (${project},2,'Round at the end.',1)`

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: ['D2'] })

      yield* catalog.decisions.configure({
        version: settings.version,
        observer: { ...observer, enabled: false },
      })

      expect(yield* check(worker)).toEqual({ queries: ['Query'], topics: undefined })
    }),
  ))
