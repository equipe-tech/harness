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
import type { MemoryNote, MemoryPolicy, MemoryScope } from '@harness/contracts/memory'
import { Context, Effect, Layer } from 'effect'
import type { Scope } from 'effect'
import { SqlClient } from 'effect/sql'

import { memoryReader, readThreadMemory } from './memory-reader.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

const project = '/project'
const source = ThreadId.make('source')
const worker = ThreadId.make('worker')

const setup = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject
  const caller = yield* catalog.create(thread)

  yield* catalog.create({ ...thread, startId: source, origin: InputId.make('source') })

  yield* catalog.prepareWorker(worker, caller)

  const sql = Context.get(yield* Layer.build(threadDatabaseReader(filename)), SqlClient.SqlClient)
  const { memory } = catalog

  const configure = (scope: MemoryScope, policy: MemoryPolicy) =>
    Effect.flatMap(memory.read(scope), ({ version }) =>
      memory.update({ project: scope, version, change: { _tag: 'Configure', policy } }),
    )

  const save = (scope: MemoryScope, topic: string, link: MemoryNote['source'] = null) =>
    Effect.flatMap(memory.read(scope), ({ version }) =>
      memory.update({
        project: scope,
        version,
        change: {
          _tag: 'Save',
          id: null,
          note: { kind: 'Preference', topic, text: `${topic} text`, source: link },
        },
      }),
    )

  const edit = (statement: string) =>
    Effect.sync(() => {
      using db = new Database(filename)

      db.run(statement)
    })

  const read = (id = caller) => readThreadMemory(sql, id)

  const topics = Effect.map(read(), (saved) =>
    saved?.entries.map(({ scope, topic }) => `${scope} ${topic}`),
  )

  return { caller, catalog, filename, configure, save, edit, read, topics }
})

const run = <E>(scenario: Effect.Effect<void, E, Scope.Scope>) =>
  scenario.pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)

test('each model lookup checks permission and notes in one reader request, without a transaction', () =>
  run(
    Effect.gen(function* () {
      const { caller, filename, save, configure } = yield* setup
      const requests: Array<string> = []

      class Reader extends Worker {
        override postMessage(message: { readonly _tag: string }) {
          requests.push(message._tag)

          super.postMessage(message)
        }
      }

      yield* Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

      const context = yield* Layer.build(
        threadDatabaseReader(filename).pipe(
          Layer.provide(
            threadDatabaseWorkers(filename, (url, reader) =>
              reader ? new Reader(url) : new Worker(url),
            ),
          ),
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
  run(
    Effect.gen(function* () {
      const { save, edit, read } = yield* setup

      yield* save(project, 'Dock')

      yield* edit('CREATE VIEW thread_events AS SELECT invalid_column FROM threads')

      expect(yield* read()).toBeUndefined()
    }),
  ))

test('a project without notes still reports its history policy until memory is off or the project is removed', () =>
  run(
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

test('personal notes follow their own switch and yield to project notes with the same topic, newest first', () =>
  run(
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
  run(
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
  run(
    Effect.gen(function* () {
      const { caller, filename } = yield* setup
      const requests: Array<string> = []

      class Reader extends Worker {
        override postMessage(message: { readonly _tag: string }) {
          requests.push(message._tag)

          super.postMessage(message)
        }
      }

      const workers = yield* Layer.build(
        residentDatabaseWorkers(filename, (url, reader) =>
          reader ? new Reader(url) : new Worker(url),
        ),
      )

      const catalog = Context.get(
        yield* Layer.build(threadCatalogLayer(filename, 'Resident')).pipe(
          Effect.provideContext(workers),
        ),
        ThreadCatalog,
      )

      const configure = (scope: MemoryScope, policy: MemoryPolicy) =>
        Effect.flatMap(catalog.memory.read(scope), ({ version }) =>
          catalog.memory.update({ project: scope, version, change: { _tag: 'Configure', policy } }),
        )

      const save = (scope: MemoryScope, topic: string) =>
        Effect.flatMap(catalog.memory.read(scope), ({ version }) =>
          catalog.memory.update({
            project: scope,
            version,
            change: {
              _tag: 'Save',
              id: null,
              note: { kind: 'Preference', topic, text: `${topic} text`, source: null },
            },
          }),
        )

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
    }),
  ))
