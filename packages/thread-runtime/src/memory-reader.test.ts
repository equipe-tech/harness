import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { MemoryReader } from '@harness/agent-loop/context-memory'
import type { VisibleMemory } from '@harness/agent-loop/context-memory'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer } from 'effect'

import { memoryReader } from './memory-reader.ts'
import { startProject } from './thread-starts.fixture.ts'

const caller = ThreadId.make('caller')
const worker = ThreadId.make('worker')
const source = ThreadId.make('source')

const setup = Effect.gen(function* () {
  const { catalog, filename, thread } = yield* startProject

  yield* catalog.create({ ...thread, startId: caller })

  yield* catalog.create({ ...thread, startId: source, origin: InputId.make('source') })

  yield* catalog.prepareWorker(worker, caller)

  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new Database(filename)),
    (open) => Effect.sync(() => open.close()),
  )

  const context = yield* Layer.build(memoryReader(filename))

  return { db, filename, read: Context.get(context, MemoryReader) }
})

const personal = "INSERT INTO memory_settings VALUES('','v1',1,'Private',0)"
const shared = "INSERT INTO memory_settings VALUES('/project','v1',1,'User',1)"

const note =
  "INSERT INTO memory_entries VALUES('','locale','Preference','Locale','locale','Use Portuguese',7,NULL,NULL,NULL)"

const decision =
  "INSERT INTO memory_entries VALUES('/project','dock','Decision','Dock','dock','Use dock six',9,'source',1,0)"

const locale: VisibleMemory['entries'][number] = {
  id: 'locale',
  kind: 'Preference',
  topic: 'Locale',
  text: 'Use Portuguese',
  updatedAt: 7,
  source: null,
  available: true,
  scope: 'personal',
}

test('personal notes stay readable before the event log exists, and only under a saved, valid policy', () =>
  Effect.gen(function* () {
    const { db, read } = yield* setup

    db.run(note)

    expect(yield* read(caller)).toEqual({ history: 'Private', entries: [] })

    db.run(personal)

    expect(yield* read(caller)).toEqual({ history: 'Private', entries: [locale] })
    expect(yield* read(worker)).toBeUndefined()

    db.run("UPDATE memory_settings SET enabled=0 WHERE scope=''")

    expect(yield* read(caller)).toEqual({ history: 'Private', entries: [] })

    db.run("UPDATE memory_settings SET enabled=1,history='Everyone' WHERE scope=''")

    expect(yield* read(caller)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.runPromise))

test('each read rechecks the linked source, worker access and project switch', () =>
  Effect.gen(function* () {
    const { db, filename, read } = yield* setup

    yield* Layer.build(ThreadStore.sqlite(filename))

    db.run(personal)

    db.run(note)

    db.run(shared)

    db.run(decision)

    const withoutDecision: VisibleMemory = { history: 'User', entries: [locale] }

    expect(yield* read(caller)).toEqual(withoutDecision)

    db.run("INSERT INTO thread_events(thread_id,sequence,payload) VALUES('source',1,'{}')")

    const visible: VisibleMemory = {
      history: 'User',
      entries: [
        {
          id: 'dock',
          kind: 'Decision',
          topic: 'Dock',
          text: 'Use dock six',
          updatedAt: 9,
          source: { thread: source, sequence: 1, revision: 0 },
          available: true,
          scope: 'project',
        },
        locale,
      ],
    }

    expect(yield* read(caller)).toEqual(visible)
    expect(yield* read(worker)).toEqual(visible)

    db.run("UPDATE threads SET archived_at=1 WHERE id='source'")

    expect(yield* read(worker)).toEqual(withoutDecision)

    db.run("UPDATE memory_settings SET workers=0 WHERE scope='/project'")

    expect(yield* read(worker)).toBeUndefined()
    expect(yield* read(caller)).toEqual(withoutDecision)

    db.run("UPDATE memory_settings SET enabled=0 WHERE scope='/project'")

    expect(yield* read(caller)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.runPromise))

test('empty scopes keep their policy, then show both scopes in order without reusing a prior grant', () =>
  Effect.gen(function* () {
    const { db, read } = yield* setup

    expect(yield* read(caller)).toEqual({ history: 'Private', entries: [] })
    expect(yield* read(worker)).toBeUndefined()

    db.run(shared)

    expect(yield* read(worker)).toEqual({ history: 'User', entries: [] })

    db.run(personal)

    db.run(note)

    db.run(
      "INSERT INTO memory_entries VALUES('/project','web','Preference','Server','server','Bun',8,NULL,NULL,NULL)",
    )

    db.run(
      "INSERT INTO memory_entries VALUES('/project','api','Preference','Tests','tests','SQLite',8,NULL,NULL,NULL)",
    )

    db.run(
      "INSERT INTO memory_entries VALUES('/project','tools','Preference','Tools','tools','Tools',9,NULL,NULL,NULL)",
    )

    db.run(
      "INSERT INTO memory_entries VALUES('/elsewhere','private','Preference','Hidden','hidden','Other',11,NULL,NULL,NULL)",
    )

    expect((yield* read(worker))?.entries.map(({ id }) => id)).toEqual([
      'tools',
      'api',
      'web',
      'locale',
    ])

    db.run("UPDATE threads SET archived_at=1 WHERE id='caller'")

    expect(yield* read(worker)).toBeUndefined()
    expect(yield* read(caller)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.runPromise))

test('the active server reader never supplies policy for another database with the same thread id', () =>
  Effect.gen(function* () {
    const left = yield* setup
    const right = yield* setup

    left.db.run(shared)

    right.db.run(personal)

    right.db.run(note)

    yield* Effect.gen(function* () {
      expect(yield* left.read(worker)).toEqual({ history: 'User', entries: [] })
      expect(yield* right.read(worker)).toBeUndefined()
      expect(yield* right.read(caller)).toEqual({ history: 'Private', entries: [locale] })

      left.db.run("UPDATE memory_settings SET workers=0 WHERE scope='/project'")

      expect(yield* left.read(worker)).toBeUndefined()
    }).pipe(Effect.provide(threadDatabaseWorkers(left.filename)))
  }).pipe(Effect.scoped, Effect.runPromise))
