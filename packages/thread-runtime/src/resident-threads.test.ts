import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Scope } from 'effect'

import { makeResidentThreads } from './resident-threads.ts'
import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import type { SavedThread } from './thread-runtime.ts'

const run = <A, E>(scenario: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const worker = ThreadId.make('worker')
const reclaimed = { path: '/old', project: '/project', branch: 'topic', head: 'saved' }

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const writers: Array<Worker> = []

  const workers = yield* Layer.build(
    threadDatabaseWorkers(filename, (entry, readonly) => {
      const started = new Worker(entry)

      if (!readonly) {
        writers.push(started)
      }

      return started
    }),
  )

  const scope = yield* Scope.fork(yield* Effect.scope)
  const database = yield* serverDatabase(filename).pipe(Effect.provideContext(workers))

  if (!database) {
    return yield* Effect.die('Missing database workers')
  }

  const catalog = Context.get(
    yield* Layer.buildWithScope(threadCatalogLayer(filename, 'Resident'), scope).pipe(
      Effect.provideContext(workers),
    ),
    ThreadCatalog,
  )

  const id = yield* catalog.create({
    cwd: '/old',
    project: '/project',
    systemPrompt: 'Fixture.',
    model: 'fixture',
    thinking: 'low',
    speed: 'standard',
  })

  yield* catalog.prepareWorker(worker, id)

  const read = (thread: ThreadId) =>
    catalog
      .read(thread)
      .pipe(Effect.provideContext(workers), Effect.map(Option.getOrUndefined), Effect.orDie)

  const external = (statement: string) =>
    Effect.sync(() => {
      using db = new Database(filename)

      db.run(statement)
    })

  return { catalog, database, id, read, external, writers, close: Scope.close(scope, Exit.void) }
})

type Project = Effect.Success<typeof project>

const original = {
  cwd: '/old',
  project: '/project',
  systemPrompt: 'Outside',
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
  account: null,
  archivedAt: null,
  readOnly: false,
  captain: null,
  sideChat: null,
  inherited: null,
}

const settings = { model: 'next', thinking: 'high', speed: 'fast' }

test('equal worker IDs use the catalog and account of their own database', () =>
  run(
    Effect.gen(function* () {
      const first = yield* project
      const second = yield* project

      yield* first.catalog.updateSettings(worker, { ...settings, account: 'work' })

      expect(yield* first.read(worker)).toMatchObject({ model: 'next', account: 'work' })
      expect(yield* second.read(worker)).toMatchObject({ model: 'fixture', account: null })

      yield* second.close

      expect(yield* first.read(worker)).toMatchObject({ model: 'next', account: 'work' })
    }),
  ))

test('a writer sees its own settings without publishing a rolled back savepoint', () =>
  run(
    Effect.gen(function* () {
      const { catalog, database, id, read } = yield* project

      yield* read(id)

      const result = yield* database.writer.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* catalog.updateSettings(id, settings)

            expect(Option.getOrThrow(yield* catalog.find(id)).model).toBe('next')

            return yield* Effect.fail('rollback')
          }),
        )
        .pipe(Effect.flip)

      expect(result).toBe('rollback')
      expect((yield* read(id))?.model).toBe('fixture')
    }),
  ))

test('a pinned reader keeps its snapshot without replacing committed settings', () =>
  run(
    Effect.gen(function* () {
      const { catalog, database, id, read } = yield* project

      yield* database.reader.withTransaction(
        Effect.gen(function* () {
          expect((yield* read(id))?.model).toBe('fixture')

          yield* catalog.updateSettings(id, settings)

          expect((yield* read(id))?.model).toBe('fixture')
        }),
      )

      expect((yield* read(id))?.model).toBe('next')
    }),
  ))

const moved = { path: '/old', project: '/project', nextPath: '/new', nextProject: '/moved' }

const writers: ReadonlyArray<
  readonly [
    string,
    (project: Project) => Effect.Effect<unknown, unknown>,
    { readonly coordinator: object | undefined; readonly worker: object | undefined },
  ]
> = [
  [
    'settings',
    ({ catalog, id }) => catalog.updateSettings(id, { ...settings, account: 'work' }),
    {
      coordinator: { ...settings, account: 'work' },
      worker: { model: 'fixture', account: null },
    },
  ],
  [
    'archive',
    ({ catalog, id }) => catalog.archives.archive(id, 5),
    { coordinator: { archivedAt: 5 }, worker: { archivedAt: 5 } },
  ],
  [
    'reconnect',
    ({ catalog, id }) => catalog.storage.reconnect({ id, ...moved }),
    {
      coordinator: { cwd: '/new', project: '/moved' },
      worker: { cwd: '/new', project: '/moved' },
    },
  ],
  [
    'deletion',
    ({ catalog, id }) =>
      Effect.flatMap(catalog.deletions.snapshot(id), (members) =>
        catalog.deletions.remove(id, members, null),
      ),
    { coordinator: undefined, worker: undefined },
  ],
]

test('a resident side chat never keeps an access that the user changed', () =>
  run(
    Effect.gen(function* () {
      const { catalog, id, read } = yield* project
      const side = ThreadId.make('side')

      yield* catalog.sideChats.create({
        id: side,
        parent: id,
        through: 0,
        access: 'Edits',
        settings,
        account: null,
      })

      expect((yield* read(side))?.sideChat?.access).toBe('Edits')

      yield* catalog.sideChats.setAccess(side, 'ReadOnly')

      expect((yield* read(side))?.sideChat?.access).toBe('ReadOnly')
    }),
  ))

test.each(writers)(
  'a committed %s replaces the resident coordinator and worker',
  (_name, write, expected) =>
    run(
      Effect.gen(function* () {
        const opened = yield* project
        const { catalog, id, read, external } = opened

        yield* read(id)

        yield* read(worker)

        yield* external("UPDATE threads SET system_prompt = 'Outside'")

        expect((yield* read(id))?.systemPrompt).toBe('Fixture.')
        expect(Option.getOrThrow(yield* catalog.find(id)).systemPrompt).toBe('Fixture.')

        yield* write(opened)

        const members = [
          { saved: yield* read(id), value: expected.coordinator },
          { saved: yield* read(worker), value: expected.worker },
        ]

        for (const { saved, value } of members) {
          expect(saved).toEqual(
            value && { ...original, ...value, coordinator: saved?.coordinator ?? null },
          )
        }

        expect([yield* catalog.find(id), yield* catalog.find(worker)]).toEqual(
          members.map((member) => Option.fromUndefinedOr(member.saved)),
        )
      }),
    ),
)

test('unarchive stays invisible to residents until the surrounding restore commits', () =>
  run(
    Effect.gen(function* () {
      const { catalog, id, read } = yield* project
      const { archives, storage } = catalog

      yield* archives.archive(id, 5)

      yield* archives.recordReclaim(reclaimed)

      yield* read(id)

      const during = yield* Deferred.make<number | null | undefined>()

      const observe = Effect.gen(function* () {
        const saved = yield* read(id)

        yield* Deferred.succeed(during, saved?.archivedAt)
      })

      yield* archives.commitRestore(
        reclaimed,
        storage.remember(reclaimed),
        Effect.andThen(archives.unarchive(id), observe),
      )

      expect(yield* Deferred.await(during)).toBe(5)

      expect((yield* read(id))?.archivedAt).toBeNull()
      expect((yield* read(worker))?.archivedAt).toBeNull()
    }),
  ))

test('a rolled back change leaves later reads resident', () =>
  run(
    Effect.gen(function* () {
      const { catalog, id, read, external } = yield* project

      yield* read(id)

      const request = { id, ...moved }

      yield* catalog.storage
        .reconnect(request, Effect.interrupt)
        .pipe(Effect.exit, Effect.forkChild, Effect.flatMap(Fiber.join))

      expect((yield* read(id))?.cwd).toBe('/old')

      yield* external("UPDATE threads SET system_prompt = 'Outside'")

      expect((yield* read(id))?.systemPrompt).toBe('Fixture.')
    }),
  ))

test('a writer lost before its reply leaves only durable reads', () =>
  run(
    Effect.gen(function* () {
      const { catalog, id, read, external, writers: started } = yield* project

      yield* read(id)

      const terminate = Effect.callback<void>((resume) => {
        const current = started.at(-1)

        current?.addEventListener('close', () => resume(Effect.void), { once: true })

        current?.terminate()
      })

      const failed = yield* Effect.flip(catalog.storage.reconnect({ id, ...moved }, terminate))

      expect(failed.cause).toMatchObject({ reason: { _tag: 'ConnectionError' } })

      expect((yield* read(id))?.cwd).toBe('/old')

      yield* external("UPDATE threads SET cwd = '/late'")

      expect((yield* read(id))?.cwd).toBe('/late')
    }),
  ))

test('closing the residents releases them and keeps durable reads', () =>
  run(
    Effect.gen(function* () {
      const { id, read, external, close } = yield* project

      yield* read(id)

      yield* close

      yield* external("UPDATE threads SET model = 'late'")

      expect((yield* read(id))?.model).toBe('late')

      yield* external("UPDATE threads SET model = 'later'")

      expect((yield* read(id))?.model).toBe('later')
    }),
  ))

const saved: SavedThread = {
  cwd: '/project',
  project: null,
  systemPrompt: '',
  model: 'old',
  thinking: 'low',
  speed: 'standard',
  account: null,
  coordinator: null,
  archivedAt: null,
  readOnly: false,
  captain: null,
  sideChat: null,
  inherited: null,
}

const counted = (thread: SavedThread) => {
  let loads = 0

  const load = Effect.sync(() => {
    loads++

    return Option.some(thread)
  })

  return { load, loads: () => loads }
}

const coordinator = ThreadId.make('coordinator')

const overlaps = [
  ['starts before a change and ends during it', 'before', 'during'],
  ['starts before a change and ends after it', 'before', 'after'],
  ['starts during a change and ends after it', 'during', 'after'],
] as const

test.each(overlaps)('a read that %s is not retained', (_name, start, end) =>
  run(
    Effect.gen(function* () {
      const residents = yield* makeResidentThreads()
      const loading = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const writing = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()

      const stale = Deferred.succeed(loading, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as(Option.some(saved)),
      )

      const startRead = Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(residents.find(coordinator, stale))

        yield* Deferred.await(loading)

        return fiber
      })

      const early = start === 'before' ? yield* startRead : undefined

      const change = yield* residents
        .change(
          Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(commit))),
          coordinator,
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(writing)

      const reading = early ?? (yield* startRead)

      const settle = [
        Effect.andThen(Deferred.succeed(finish, undefined), Fiber.join(reading)),
        Effect.andThen(Deferred.succeed(commit, undefined), Fiber.join(change)),
      ]

      yield* Effect.forEach(end === 'during' ? settle : settle.toReversed(), (step) => step, {
        discard: true,
      })

      const fresh = Effect.succeed(Option.some({ ...saved, model: 'new' }))

      expect(yield* residents.find(coordinator, fresh)).toMatchObject({ value: { model: 'new' } })
    }),
  ),
)

test('evicts the least recently read thread at the thread limit', () =>
  run(
    Effect.gen(function* () {
      const residents = yield* makeResidentThreads()
      const { load, loads } = counted(saved)
      const visit = (index: number) => residents.find(ThreadId.make(`thread-${index}`), load)

      for (let index = 0; index < 256; index++) {
        yield* visit(index)
      }

      const held = yield* visit(0)

      yield* visit(256)

      expect(loads()).toBe(257)

      yield* visit(0)

      expect(loads()).toBe(257)

      yield* visit(1)

      expect(loads()).toBe(258)
      expect(held).toEqual(Option.some(saved))
    }),
  ))

test('bounds retained prompts and never keeps a missing thread', () =>
  run(
    Effect.gen(function* () {
      const residents = yield* makeResidentThreads()
      const large = counted({ ...saved, systemPrompt: 'x'.repeat(3 * 1024 * 1024) })
      const oversized = counted({ ...saved, systemPrompt: 'x'.repeat(4 * 1024 * 1024) })
      const first = ThreadId.make('first')
      const second = ThreadId.make('second')

      yield* residents.find(first, large.load)

      yield* residents.find(ThreadId.make('oversized'), oversized.load)

      yield* residents.find(ThreadId.make('oversized'), oversized.load)

      expect(oversized.loads()).toBe(2)

      const account = counted({ ...saved, account: 'a'.repeat(4 * 1024 * 1024) })

      yield* residents.find(second, account.load)

      yield* residents.find(second, account.load)

      expect(account.loads()).toBe(2)

      yield* residents.find(first, large.load)

      expect(large.loads()).toBe(1)

      yield* residents.find(second, large.load)

      yield* residents.find(first, large.load)

      expect(large.loads()).toBe(3)

      const missing = ThreadId.make('missing')

      expect(yield* residents.find(missing, Effect.succeedNone)).toEqual(Option.none())

      const created = yield* residents.find(missing, Effect.succeed(Option.some(saved)))

      expect(created).toEqual(Option.some(saved))
    }),
  ))
