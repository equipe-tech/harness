import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem, Layer, Option, Schema } from 'effect'

import {
  readStoredThread,
  runtimeConfiguration,
  ThreadCatalog,
  threadCatalogLayer,
} from './thread-runtime.ts'

const savedCatalog = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
  const filename = join(directory, 'threads.sqlite')
  const catalog = threadCatalogLayer(filename)

  yield* ThreadCatalog.use((threads) => threads.addProject('/saved-project')).pipe(
    Effect.provide(catalog),
  )

  return { filename, catalog }
})

test('reads an up-to-date catalog while another connection holds the write lock', async () => {
  const projects = await Effect.runPromise(
    Effect.gen(function* () {
      const { filename, catalog } = yield* savedCatalog

      using writer = new Database(filename)

      writer.run('BEGIN IMMEDIATE')

      return yield* ThreadCatalog.use((threads) => threads.projects).pipe(Effect.provide(catalog))
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(projects).toEqual(['/saved-project'])
})

test('keeps the workers of an older catalog writable and new read-only workers restricted', async () => {
  const settings = { model: 'test', thinking: 'low', speed: 'standard' }
  const writer = ThreadId.make('saved-writer')
  const reader = ThreadId.make('new-reader')

  const result = await Effect.gen(function* () {
    const { filename, catalog } = yield* savedCatalog

    const coordinator = yield* ThreadCatalog.use((threads) =>
      Effect.gen(function* () {
        const id = yield* threads.create({ cwd: '/project', systemPrompt: 'Prompt.', ...settings })

        yield* threads.prepareWorker(writer, id)

        return id
      }),
    ).pipe(Effect.provide(catalog))

    {
      using db = new Database(filename)

      db.run('ALTER TABLE threads DROP COLUMN read_only')
    }

    const unmigrated = yield* readStoredThread(filename, writer)

    yield* ThreadCatalog.use((threads) =>
      threads.prepareWorker(reader, coordinator, {
        role: { name: 'readonly', readOnly: true },
      }),
    ).pipe(Effect.provide(catalog))

    const reopened = yield* ThreadCatalog.use((threads) =>
      Effect.all([threads.find(writer), threads.find(reader)]),
    ).pipe(Effect.provide(catalog))

    return [unmigrated, ...reopened].map((found) => {
      const thread = Option.getOrThrow(found)

      return {
        readOnly: thread.readOnly,
        readOnlyTools: runtimeConfiguration({ ...thread, thinking: 'low', speed: 'standard' })
          .readOnlyTools,
        systemPrompt: thread.systemPrompt,
      }
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const writable = {
    readOnly: false,
    readOnlyTools: undefined,
    systemPrompt:
      'Prompt.\n\n# Worker\n\nYou are a worker. Your coordinator, another agent, gave you this task. You cannot see its conversation. If you need a decision, call ask, and the coordinator answers. Your final message is the result that it receives. State what you did, what you checked, and what you could not verify.\n\nHarness does not wake a worker, so completion "resume" is not available to you. Wait for a long command in this turn: start it with exec_command and collect it with write_stdin, using a long yield_time_ms.',
  }

  expect(result).toEqual([
    writable,
    writable,
    {
      readOnly: true,
      readOnlyTools: true,
      systemPrompt:
        'Prompt.\n\n# Worker\n\nYou are a worker. Your coordinator, another agent, gave you this task. You cannot see its conversation. If you need a decision, call ask, and the coordinator answers. Your final message is the result that it receives. State what you did, what you checked, and what you could not verify.\n\n# Worker role: readonly\n\nYou are a read-only worker. You have no shell and cannot change files. Report what you could not verify.',
    },
  ])
})

test('guards a settings update using saved values rather than an earlier snapshot', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const filename = join(cwd, 'threads.sqlite')

    const context = yield* Layer.build(
      Layer.merge(threadCatalogLayer(filename), ThreadStore.sqlite(filename)),
    )

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(context))
    const store = yield* ThreadStore.pipe(Effect.provide(context))

    const desired = {
      model: 'fixture',
      thinking: 'low',
      speed: 'standard',
    } as const

    const id = yield* catalog.create({ cwd, systemPrompt: '', ...desired })

    using writer = new Database(filename)

    writer.run("UPDATE threads SET speed = 'fast' WHERE id = ?", [id])

    const inputId = InputId.make('queued')

    const queued = Schema.decodeUnknownSync(ThreadEventData)({
      _tag: 'InputQueued',
      inputId,
      text: 'Start',
      delivery: 'Interrupt',
    })

    yield* store.appendBatch(id, [
      queued,
      { _tag: 'InputAccepted', inputId, runId: RunId.make('open') },
    ])

    const update = yield* catalog.updateSettings(id, desired).pipe(Effect.result)
    const saved = yield* catalog.find(id)

    return { update, saved }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result.update).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ThreadSettingsOpenRun' },
  })

  expect(result.saved).toMatchObject({ _tag: 'Some', value: { speed: 'fast' } })
})

test('clamps acknowledgments to saved events and never lowers the read sequence', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      const catalog = threadCatalogLayer(filename)
      const id = ThreadId.make('saved')
      using db = new Database(filename)

      db.run(`CREATE TABLE threads (
        id TEXT PRIMARY KEY NOT NULL,
        cwd TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        model TEXT NOT NULL,
        thinking TEXT NOT NULL,
        speed TEXT NOT NULL,
        tool_mode TEXT NOT NULL,
        project TEXT,
        origin_input TEXT
      ) WITHOUT ROWID`)

      db.run('CREATE TABLE projects (path TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID')

      db.run('CREATE UNIQUE INDEX threads_origin_input ON threads (origin_input)')

      db.run(
        "INSERT INTO threads VALUES (?, '/project', '', 'test', 'low', 'standard', 'code', NULL, NULL)",
        [id],
      )

      const ack = (sequence: number) =>
        Effect.flatMap(ThreadCatalog, (threads) => threads.markRead(id, sequence)).pipe(
          Effect.provide(catalog),
        )

      const read = () => db.query('SELECT read_sequence FROM threads').values()

      yield* Effect.all([Layer.build(catalog), Layer.build(threadCatalogLayer(filename))], {
        concurrency: 'unbounded',
      })

      yield* ack(99)

      const beforeEvents = read()

      db.run(
        'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, PRIMARY KEY (thread_id, sequence)) WITHOUT ROWID',
      )

      db.run('INSERT INTO thread_events VALUES (?, 1), (?, 2), (?, 99)', [id, id, 'unrelated'])

      yield* ack(99)

      db.run('INSERT INTO thread_events VALUES (?, 3)', [id])

      yield* Effect.all([ack(1), ack(2), ack(0)], { concurrency: 'unbounded' })

      const unknown = yield* ThreadCatalog.use((threads) =>
        threads.markRead(ThreadId.make('missing'), 9),
      ).pipe(Effect.provide(catalog))

      return { beforeEvents, final: read(), unknown }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result).toEqual({ beforeEvents: [[0]], final: [[2]], unknown: false })
})

test('rolls back the catalog migration and releases the write lock on failure', async () => {
  const { result, projects, columns } = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      using db = new Database(filename)

      db.run(`CREATE TABLE threads (
        id TEXT PRIMARY KEY NOT NULL,
        cwd TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        model TEXT NOT NULL,
        thinking TEXT NOT NULL,
        speed TEXT NOT NULL,
        tool_mode TEXT NOT NULL,
        origin_input TEXT
      ) WITHOUT ROWID`)

      db.run(`INSERT INTO threads VALUES
        ('one', '/project', '', 'test', 'low', 'standard', 'code', 'duplicate'),
        ('two', '/project', '', 'test', 'low', 'standard', 'code', 'duplicate')`)

      const result = yield* Effect.result(Layer.build(threadCatalogLayer(filename)))

      db.run('PRAGMA busy_timeout = 0')

      db.run('BEGIN IMMEDIATE')

      db.run('ROLLBACK')

      const projects = db.query("SELECT name FROM sqlite_schema WHERE name = 'projects'").values()

      const columns = db
        .query("SELECT name FROM pragma_table_info('threads') WHERE name = 'project'")
        .values()

      return { result, projects, columns }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ThreadCatalogError', operation: 'open' },
  })

  expect(projects).toEqual([])
  expect(columns).toEqual([])
})

test('drops the saved tool mode and creates threads in a catalog saved before code mode only', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      const id = ThreadId.make('saved-in-direct-mode')

      {
        using db = new Database(filename)

        db.run(`CREATE TABLE threads (
          id TEXT PRIMARY KEY NOT NULL,
          cwd TEXT NOT NULL,
          system_prompt TEXT NOT NULL,
          model TEXT NOT NULL,
          thinking TEXT NOT NULL,
          speed TEXT NOT NULL,
          tool_mode TEXT NOT NULL,
          project TEXT,
          origin_input TEXT,
          read_sequence INTEGER NOT NULL DEFAULT 0,
          coordinator TEXT
        ) WITHOUT ROWID`)

        db.run('CREATE TABLE projects (path TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID')

        db.run('CREATE UNIQUE INDEX threads_origin_input ON threads (origin_input)')

        db.run(`INSERT INTO threads VALUES
          ('${id}', '/project', 'Prompt.', 'test', 'low', 'standard', 'direct', NULL, NULL, 0, NULL)`)
      }

      return yield* Effect.gen(function* () {
        const catalog = yield* ThreadCatalog

        const created = yield* catalog.create({
          cwd: '/project',
          systemPrompt: 'Prompt.',
          model: 'test',
          thinking: 'medium',
          speed: 'standard',
        })

        using db = new Database(filename, { readonly: true })

        return {
          saved: yield* catalog.find(id),
          created: yield* catalog.find(created),
          columns: db
            .query("SELECT name FROM pragma_table_info('threads') WHERE name = 'tool_mode'")
            .values(),
        }
      }).pipe(Effect.provide(threadCatalogLayer(filename)))
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result.columns).toEqual([])

  expect(Option.getOrThrow(result.saved)).toEqual({
    cwd: '/project',
    systemPrompt: 'Prompt.',
    model: 'test',
    thinking: 'low',
    speed: 'standard',
    account: null,
    coordinator: null,
    project: null,
    archivedAt: null,
    readOnly: false,
  })

  expect(Option.getOrThrow(result.created)).toMatchObject({ thinking: 'medium', coordinator: null })
})

test('gives a new worker the requested settings and keeps them for a known worker', async () => {
  const worker = ThreadId.make('known-worker')

  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()

    const catalog = yield* ThreadCatalog.pipe(
      Effect.provide(yield* Layer.build(threadCatalogLayer(join(cwd, 'threads.sqlite')))),
    )

    const id = yield* catalog.create({
      cwd,
      systemPrompt: '',
      model: 'first',
      thinking: 'low',
      speed: 'standard',
    })

    yield* catalog.prepareWorker(worker, id, {
      settings: { model: 'second', thinking: 'high', speed: 'fast' },
    })

    yield* catalog.updateSettings(id, { model: 'third', thinking: 'medium', speed: 'standard' })

    yield* catalog.prepareWorker(worker, id)

    return { id, saved: yield* catalog.find(worker) }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(Option.getOrThrow(result.saved)).toMatchObject({
    coordinator: result.id,
    model: 'second',
    thinking: 'high',
    speed: 'fast',
  })
})

test('archives a coordinator with its workers only when none has an open run', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const filename = join(cwd, 'threads.sqlite')

    const context = yield* Layer.build(
      Layer.merge(threadCatalogLayer(filename), ThreadStore.sqlite(filename)),
    )

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(context))
    const store = yield* ThreadStore.pipe(Effect.provide(context))
    const settings = { model: 'fixture', thinking: 'low', speed: 'standard' } as const
    const coordinator = yield* catalog.create({ cwd, systemPrompt: '', ...settings })
    const worker = ThreadId.make('worker')

    yield* catalog.prepareWorker(worker, coordinator)

    const inputId = InputId.make('task')
    const runId = RunId.make('worker-run')

    yield* store.appendBatch(worker, [
      Schema.decodeUnknownSync(ThreadEventData)({
        _tag: 'InputQueued',
        inputId,
        text: 'Task',
        delivery: 'Interrupt',
      }),
      { _tag: 'InputAccepted', inputId, runId },
    ])

    const refused = yield* catalog.archives.archive(coordinator, 1).pipe(Effect.flip)
    const open = yield* catalog.find(coordinator)

    yield* store.appendBatch(worker, [{ _tag: 'RunEnded', runId }])

    yield* catalog.archives.archive(coordinator, 2)

    const archived = [yield* catalog.find(coordinator), yield* catalog.find(worker)]

    yield* catalog.archives.unarchive(coordinator)

    const restored = [yield* catalog.find(coordinator), yield* catalog.find(worker)]

    return { refused, open, archived, restored }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result.refused).toMatchObject({ _tag: 'ThreadSettingsOpenRun' })
  expect(result.open).toMatchObject({ _tag: 'Some', value: { archivedAt: null } })

  expect(result.archived).toMatchObject([
    { _tag: 'Some', value: { archivedAt: 2 } },
    { _tag: 'Some', value: { archivedAt: 2 } },
  ])

  expect(result.restored).toMatchObject([
    { _tag: 'Some', value: { archivedAt: null } },
    { _tag: 'Some', value: { archivedAt: null } },
  ])
})

const acceptedInput = (inputId: InputId, runId: RunId) => [
  Schema.decodeUnknownSync(ThreadEventData)({
    _tag: 'InputQueued',
    inputId,
    text: 'Task',
    delivery: 'Interrupt',
  }),
  { _tag: 'InputAccepted', inputId, runId } as const,
]

test('deletes a coordinator with its workers and their events only when no worker run is open', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const filename = join(cwd, 'threads.sqlite')

    const context = yield* Layer.build(
      Layer.merge(threadCatalogLayer(filename), ThreadStore.sqlite(filename)),
    )

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(context))
    const store = yield* ThreadStore.pipe(Effect.provide(context))
    const settings = { model: 'fixture', thinking: 'low', speed: 'standard' } as const
    const coordinator = yield* catalog.create({ cwd, systemPrompt: '', ...settings })
    const worker = ThreadId.make('worker')

    yield* catalog.prepareWorker(worker, coordinator)

    const coordinatorRun = RunId.make('coordinator-run')
    const workerRun = RunId.make('worker-run')

    yield* store.appendBatch(coordinator, [
      ...acceptedInput(InputId.make('request'), coordinatorRun),
      { _tag: 'RunEnded', runId: coordinatorRun },
    ])

    yield* store.appendBatch(worker, acceptedInput(InputId.make('task'), workerRun))

    const before = yield* catalog.deletions.snapshot(coordinator)
    const refused = yield* catalog.deletions.remove(coordinator, before, null).pipe(Effect.flip)

    const kept = {
      rows: [yield* catalog.find(coordinator), yield* catalog.find(worker)].map(Option.isSome),
      events: [(yield* store.read(coordinator)).length, (yield* store.read(worker)).length],
    }

    yield* store.appendBatch(worker, [{ _tag: 'RunEnded', runId: workerRun }])

    const stale = yield* catalog.deletions.remove(coordinator, before, null).pipe(Effect.flip)
    const current = yield* catalog.deletions.snapshot(coordinator)
    const removed = yield* catalog.deletions.remove(coordinator, current, null)

    const erased = {
      rows: [yield* catalog.find(coordinator), yield* catalog.find(worker)].map(Option.isSome),
      events: [(yield* store.read(coordinator)).length, (yield* store.read(worker)).length],
    }

    return { refused, kept, stale, removed, erased }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result.refused).toMatchObject({ _tag: 'ThreadSettingsOpenRun' })
  expect(result.kept).toEqual({ rows: [true, true], events: [3, 2] })
  expect(result.stale).toMatchObject({ _tag: 'ThreadDeletionChanged' })
  expect(result.removed).toHaveLength(2)
  expect(result.removed).toContain(ThreadId.make('worker'))
  expect(result.erased).toEqual({ rows: [false, false], events: [0, 0] })
})

test('adds workspace settings to a current catalog and keeps its saved threads', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      const id = ThreadId.make('saved-before-settings')

      yield* Effect.flatMap(ThreadCatalog, (catalog) => catalog.projects).pipe(
        Effect.provide(threadCatalogLayer(filename)),
      )

      {
        using db = new Database(filename)

        db.run('DROP TABLE workspace_settings')

        db.run(`INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, project)
          VALUES ('${id}', '/project', 'Prompt.', 'test', 'low', 'standard', '/project')`)
      }

      yield* Effect.flatMap(ThreadCatalog, (catalog) => catalog.saveDefaultFolder('/work')).pipe(
        Effect.provide(threadCatalogLayer(filename)),
      )

      return yield* Effect.flatMap(ThreadCatalog, (catalog) =>
        Effect.all({ folder: catalog.defaultFolder, thread: catalog.find(id) }),
      ).pipe(Effect.provide(threadCatalogLayer(filename)))
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(Option.getOrThrow(result.folder)).toBe('/work')

  expect(Option.getOrThrow(result.thread)).toMatchObject({ cwd: '/project' })
})

test('adds task worktree storage to a current catalog and keeps its saved projects', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const { filename, catalog } = yield* savedCatalog

      {
        using db = new Database(filename)

        db.run('DROP TABLE task_worktrees')
      }

      return yield* ThreadCatalog.use((threads) =>
        Effect.gen(function* () {
          const worker = ThreadId.make('worker')

          yield* threads.taskWorktrees.save({
            worker,
            coordinator: ThreadId.make('coordinator'),
            repository: '/saved-project/.git',
            root: '/saved-project',
            prefix: '',
            path: '/worktree',
            head: 'head',
          })

          return {
            row: yield* threads.taskWorktrees.find(worker),
            projects: yield* threads.projects,
          }
        }),
      ).pipe(Effect.provide(catalog))
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result).toMatchObject({
    row: { path: '/worktree', reported: 'head', ready: false },
    projects: ['/saved-project'],
  })
})

test('upgrades a catalog saved before project names and keeps its saved projects', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      const catalog = threadCatalogLayer(filename)

      yield* Effect.flatMap(ThreadCatalog, (threads) => threads.projects).pipe(
        Effect.provide(catalog),
      )

      {
        using db = new Database(filename)

        for (const statement of [
          'ALTER TABLE projects DROP COLUMN name',
          'ALTER TABLE projects DROP COLUMN removed_at',
          'ALTER TABLE threads DROP COLUMN title',
          'ALTER TABLE threads DROP COLUMN pinned_at',
          "INSERT INTO projects (path) VALUES ('/kept'), ('/removed')",
        ]) {
          db.run(statement)
        }
      }

      yield* Effect.flatMap(ThreadCatalog, (threads) =>
        Effect.andThen(
          threads.renameProject('/kept', 'Kept'),
          threads.removeProject('/removed', 1),
        ),
      ).pipe(Effect.provide(catalog))

      return yield* Effect.flatMap(ThreadCatalog, (threads) => threads.savedProjects).pipe(
        Effect.provide(catalog),
      )
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result).toEqual([{ path: '/kept', name: 'Kept' }])
})
