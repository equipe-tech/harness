import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Exit, Fiber, FileSystem, Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import type {
  WorkspaceBaseCursor,
  WorkspaceChangesReply,
  WorkspaceSnapshotData,
  WorkspaceSnapshotReply,
  WorkspaceThreadRow,
} from './database-protocol.ts'
import { readWorkspaceSnapshotWorker } from './database-worker-queries.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { workspaceCatalogTables } from './workspace-catalog.fixture.ts'
import { makeWorkspaceSnapshotReads } from './workspace-snapshot-reads.ts'

type WorkspaceReply =
  | { readonly _tag: 'Unchanged' }
  | WorkspaceSnapshotReply
  | WorkspaceChangesReply

type Storage = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

const withCatalog = (
  use: (storage: Storage, external: Database) => Effect.Effect<void, SqlError, Scope.Scope>,
  extraSchema = '',
  settings = '',
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    {
      using seed = new Database(filename)

      seed.exec(`
        ${settings}
        ${workspaceCatalogTables}
        INSERT INTO projects VALUES ('/a', 'A', NULL), ('/b', 'B', NULL);
        INSERT INTO threads (id, cwd, project, model, thinking, title) VALUES
          ('one', '/a', '/a', 'stub', 'low', 'First'),
          ('three', '/b', '/b', 'stub', 'low', 'Third'),
          ('two', '/b', '/b', 'stub', 'low', 'Second');
        ${extraSchema}
      `)
    }

    yield* Effect.gen(function* () {
      const storage = yield* serverDatabase(filename)

      if (!storage) {
        return yield* Effect.die('Missing server database')
      }

      using external = new Database(filename)

      yield* Effect.scoped(use(storage, external))
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const readRows = (storage: Storage) =>
  Effect.map(storage.workspaceSnapshot(), (snapshot) => snapshot?.rows ?? [])

const list = (storage: Storage) =>
  Effect.map(readRows(storage), (rows) =>
    rows.map(({ project, projectName, id, title }) => [project, projectName, id, title].join(' ')),
  )

const renameTo = (title: string) => `UPDATE threads SET title = '${title}' WHERE id = 'one'`

test('a second reader keeps the unchanged rows that the first reader returned', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      const first = yield* Scope.make()

      yield* Scope.provide(storage.reader.reserve, first)

      const before = yield* readRows(storage)

      yield* storage.reader.reserve

      yield* Scope.close(first, Exit.void)

      external.exec(renameTo('Renamed'))

      const after = yield* readRows(storage)

      expect(after.map(({ title }) => title)).toEqual(['Renamed', 'Third', 'Second'])
      expect(after[1]).toBe(before[1])
      expect(after[2]).toBe(before[2])
    }),
  ))

test('a changed pending start replaces the previous one while the saved rows stay', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      external.exec("INSERT INTO thread_starts VALUES ('later', '{}', 1, NULL, 0)")

      const before = yield* readRows(storage)

      external.exec("UPDATE thread_starts SET failure = 'Unavailable', revision = 1")

      const after = yield* storage.workspaceSnapshot()

      expect(after?.starts.map(({ id, failure, revision }) => [id, failure, revision])).toEqual([
        ['later', 'Unavailable', 1],
      ])

      expect(after?.rows[0]).toBe(before[0])
    }),
  ))

const at = (sequence: number) => ({ epoch: 'a'.repeat(32), sequence })

const row = (id: string, title: string): WorkspaceThreadRow => ({
  id,
  title,
  cwd: '/a',
  project: '/a',
  projectName: null,
  model: 'stub',
  thinking: 'low',
  readSequence: 0,
  coordinator: null,
  archivedAt: null,
  pinnedAt: null,
  lifecycle: null,
  lifecycleSequence: 0,
  lastActivityAt: null,
  settledKind: 'Idle',
  completedSequence: null,
  runStartedAt: null,
})

const stamps = { stamp: null, activeStamp: null }

const full = {
  _tag: 'WorkspaceSnapshot' as const,
  stamps,
  value: { rows: [row('one', 'First'), row('two', 'Second')], starts: [], checkpoint: at(10) },
  size: { schema: 1, bytes: 100 },
}

const patch = (sequence: number, ...rows: Array<WorkspaceThreadRow>) => ({
  _tag: 'WorkspaceChanges' as const,
  stamps,
  checkpoint: at(sequence),
  changed: rows.map(({ id }) => id),
  starts: [],
  rows,
})

test('a delayed older reply keeps its own rows and the newer base, and a reset journal replaces it', () =>
  Effect.gen(function* () {
    const requested: Array<number | undefined> = []

    const reads = makeWorkspaceSnapshotReads()

    const reader = (replies: Array<Effect.Effect<typeof full | ReturnType<typeof patch>>>) =>
      reads((_stamp: string | null, after: WorkspaceBaseCursor | null) => {
        requested.push(after?.checkpoint.sequence)

        return replies.shift() ?? Effect.die('Unexpected request')
      }).pipe(
        Effect.map((snapshot) => [
          snapshot?.checkpoint?.sequence,
          ...(snapshot?.rows.map(({ title }) => title) ?? []),
        ]),
      )

    const held = yield* Deferred.make<ReturnType<typeof patch>>()

    const slow = reader([Effect.succeed(full), Deferred.await(held)])

    const fast = reader([
      Effect.succeed(patch(12, row('one', 'A1'), row('two', 'B2'))),
      Effect.succeed(patch(13, row('one', 'A3'))),
      Effect.succeed(full),
      Effect.succeed(patch(11, row('two', 'B4'))),
    ])

    yield* slow

    const delayed = yield* Effect.forkChild(slow, { startImmediately: true })

    expect(yield* fast).toEqual([12, 'A1', 'B2'])

    yield* Deferred.succeed(held, patch(11, row('one', 'A1')))

    expect(yield* Fiber.join(delayed)).toEqual([11, 'A1', 'Second'])
    expect(yield* fast).toEqual([13, 'A3', 'B2'])
    expect(yield* fast).toEqual([10, 'First', 'Second'])
    expect(yield* fast).toEqual([11, 'First', 'B4'])
    expect(requested).toEqual([undefined, 10, 10, 12, 13, 10])
  }).pipe(Effect.runPromise))

test('a late reply without a list does not clear the newer base', () =>
  Effect.gen(function* () {
    const requested: Array<number | undefined> = []
    const reads = makeWorkspaceSnapshotReads()
    const held = yield* Deferred.make<WorkspaceSnapshotReply>()

    const reader = (replies: Array<Effect.Effect<WorkspaceSnapshotReply>>) =>
      reads((_stamp, after) => {
        requested.push(after?.checkpoint.sequence)

        return replies.shift() ?? Effect.die('Unexpected request')
      })

    const missing = { ...full, value: null, size: null }

    const slow = reader([Deferred.await(held)])

    const fast = reader([Effect.succeed(full), Effect.succeed(missing), Effect.succeed(full)])
    const delayed = yield* Effect.forkChild(slow, { startImmediately: true })

    yield* fast

    yield* Deferred.succeed(held, missing)

    expect(yield* Fiber.join(delayed)).toBeNull()
    expect(yield* fast).toBeNull()

    yield* fast

    expect(requested).toEqual([undefined, undefined, 10, undefined])
  }).pipe(Effect.runPromise))

test('created, moved, hidden, restored, submitted and deleted threads keep the saved list and its order', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      yield* list(storage)

      const steps: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        [
          "INSERT INTO threads (id, cwd, project, model, thinking, title) VALUES ('four', '/b', '/b', 'stub', 'low', 'Fourth')",
          ['/a A one First', '/b B four Fourth', '/b B three Third', '/b B two Second'],
        ],
        [
          "UPDATE threads SET project = '/a' WHERE id = 'two'",
          ['/a A one First', '/a A two Second', '/b B four Fourth', '/b B three Third'],
        ],
        [
          "UPDATE projects SET name = 'New' WHERE path = '/a'",
          ['/a New one First', '/a New two Second', '/b B four Fourth', '/b B three Third'],
        ],
        [
          "UPDATE projects SET removed_at = 1 WHERE path = '/a'",
          ['/b B four Fourth', '/b B three Third'],
        ],
        [
          "UPDATE projects SET removed_at = NULL WHERE path = '/a'",
          ['/a New one First', '/a New two Second', '/b B four Fourth', '/b B three Third'],
        ],
        [
          "INSERT INTO thread_starts VALUES ('four', '{}', 1, NULL, 0)",
          ['/a New one First', '/a New two Second', '/b B three Third'],
        ],
        [
          "DELETE FROM thread_starts; UPDATE threads SET title = 'Sent' WHERE id = 'four'",
          ['/a New one First', '/a New two Second', '/b B four Sent', '/b B three Third'],
        ],
        [
          "DELETE FROM threads WHERE id = 'one'; INSERT INTO threads (id, cwd, project, model, thinking, title) VALUES ('zero', '/a', '/a', 'stub', 'low', 'Zero')",
          ['/a New two Second', '/a New zero Zero', '/b B four Sent', '/b B three Third'],
        ],
      ]

      for (const [change, expected] of steps) {
        external.exec(change)

        expect(yield* list(storage)).toEqual([...expected])
      }
    }),
  ))

test('entering, moved and leaving threads keep the other rows and the order of the database', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      const [, third] = yield* readRows(storage)

      external.exec(`
        INSERT INTO threads (id, cwd, project, model, thinking, title) VALUES
          ('\u{1f600}', '/b', '/b', 'stub', 'low', 'Astral'),
          ('\u{ff01}', '/b', '/b', 'stub', 'low', 'Wide');
        UPDATE threads SET project = '/b' WHERE id = 'one';
        DELETE FROM threads WHERE id = 'two'
      `)

      const after = yield* readRows(storage)

      expect(after.map(({ title }) => title)).toEqual(['First', 'Third', 'Wide', 'Astral'])
      expect(after[1]).toBe(third)
    }),
  ))

test('a database in UTF-16 keeps its own order when a thread enters the list', () =>
  withCatalog(
    (storage, external) =>
      Effect.gen(function* () {
        expect((yield* readRows(storage)).map(({ id }) => id)).toEqual(['one', 'three', 'two'])

        external.exec(`INSERT INTO threads (id, cwd, project, model, thinking, title)
          VALUES ('four', '/\u0100', '/\u0100', 'stub', 'low', 'Fourth')`)

        expect((yield* readRows(storage)).map(({ id }) => id)).toEqual([
          'four',
          'one',
          'three',
          'two',
        ])
      }),
    '',
    "PRAGMA encoding = 'UTF-16le';",
  ))

test('one minute after the last whole read the next refresh reads every row again, even if the clock moved back', () =>
  Effect.gen(function* () {
    const requested: Array<number | undefined> = []

    const read = makeWorkspaceSnapshotReads()((_stamp, after) => {
      requested.push(after?.checkpoint.sequence)

      return Effect.succeed(after ? patch(after.checkpoint.sequence + 1, row('one', 'New')) : full)
    })

    yield* read

    yield* TestClock.adjust('59 seconds')

    yield* read

    yield* read

    yield* TestClock.setTime(0)

    yield* TestClock.adjust('1 second')

    const healed = yield* read

    yield* read

    expect(healed?.rows.map(({ title }) => title)).toEqual(['First', 'Second'])
    expect(requested).toEqual([undefined, 10, 11, undefined, 10])
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise))

const titles = (snapshot: WorkspaceSnapshotData | null) =>
  snapshot?.rows.map(({ title }) => title).join(' ')

const stamped = { stamp: 'current', activeStamp: null }

const wholeAt = (sequence: number, title: string) => ({
  ...full,
  stamps: stamped,
  value: { rows: [row('one', title)], starts: [], checkpoint: at(sequence) },
})

const missedAt = (sequence: number) => ({ ...patch(sequence), stamps: stamped })

const withReaders = (
  use: (
    reader: (
      replies: Array<Effect.Effect<WorkspaceReply>>,
    ) => Effect.Effect<string | undefined, SqlError>,
    requested: ReadonlyArray<readonly [string | null, number | undefined]>,
  ) => Effect.Effect<void, SqlError, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const requested: Array<readonly [string | null, number | undefined]> = []
    const reads = makeWorkspaceSnapshotReads()

    yield* use(
      (replies) =>
        reads((stamp, after) => {
          requested.push([stamp, after?.checkpoint.sequence])

          return replies.shift() ?? Effect.die('Unexpected request')
        }).pipe(Effect.map(titles)),
      requested,
    )
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise)

const unchanged = Effect.succeed({ _tag: 'Unchanged' as const })

test('a whole read by one reader also repairs the list that the other reader kept', () =>
  withReaders((reader, requested) =>
    Effect.gen(function* () {
      const first = reader([
        Effect.succeed(wholeAt(10, 'Old')),
        Effect.succeed(missedAt(11)),
        unchanged,
        unchanged,
      ])

      const second = reader([Effect.succeed(wholeAt(11, 'New'))])

      yield* first

      expect(yield* first).toBe('Old')

      yield* TestClock.adjust('1 minute')

      expect(yield* second).toBe('New')
      expect([yield* first, yield* first]).toEqual(['New', 'New'])

      expect(requested).toEqual([
        [null, undefined],
        ['current', 10],
        [null, undefined],
        ['current', 11],
        ['current', 11],
      ])
    }),
  ))

test.each([11, 12])(
  'a late patch at change %d on an older whole read never replaces the repaired list',
  (sequence) =>
    withReaders((reader, requested) =>
      Effect.gen(function* () {
        const held = yield* Deferred.make<WorkspaceReply>()

        const first = reader([
          Effect.succeed(wholeAt(10, 'Old')),
          Deferred.await(held),
          Effect.succeed({ ...patch(13, row('one', 'Newest')), stamps: stamped }),
        ])

        const second = reader([Effect.succeed(wholeAt(11, 'New'))])

        yield* first

        yield* TestClock.adjust('59 seconds')

        const late = yield* Effect.forkChild(first, { startImmediately: true })

        yield* TestClock.adjust('1 second')

        yield* second

        yield* Deferred.succeed(held, missedAt(sequence))

        yield* Fiber.join(late)

        expect(yield* first).toBe('Newest')
        expect(requested.at(-1)?.[1]).toBe(11)
      }),
    ),
)

const addHidden = (id: string, origin: string) =>
  `INSERT OR REPLACE INTO threads (id, cwd, project, model, thinking, title, origin_input) VALUES ('${id}', '/gone', '/gone', 'stub', 'low', 'Hidden', '${origin}')`

test('rows that conflict replacement deletes without a delete trigger never leave a stale list', () =>
  withCatalog(
    (storage, external) =>
      Effect.gen(function* () {
        const one = '/a A one First'
        const two = '/b B two Second'
        const three = '/b B three Third'

        expect(yield* list(storage)).toEqual([one, three, two])

        const steps: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
          [
            `UPDATE OR REPLACE threads SET origin_input = 'two' WHERE id = 'one'; ${addHidden('hidden', 'hidden')}`,
            [one, three],
          ],
          [addHidden('thief', 'three'), [one]],
          [
            "INSERT INTO threads (id, cwd, project, model, thinking, title, origin_input) VALUES ('two', '/b', '/b', 'stub', 'low', 'Second', 'again'), ('three', '/b', '/b', 'stub', 'low', 'Third', 'third')",
            [one, three, two],
          ],
          [
            "INSERT OR REPLACE INTO threads (id, cwd, project, model, thinking, title, origin_input) VALUES ('one', '/a', '/a', 'stub', 'low', 'First', 'third')",
            [one, two],
          ],
          ["INSERT INTO thread_starts VALUES ('two', '{}', 1, NULL, 0, 'start')", [one]],
          [
            "INSERT OR REPLACE INTO thread_starts VALUES ('later', '{}', 1, NULL, 0, 'start')",
            [one, two],
          ],
          ["INSERT INTO thread_starts VALUES ('two', '{}', 1, NULL, 0, 'next')", [one]],
          [
            "UPDATE OR REPLACE thread_starts SET origin_input = 'next' WHERE id = 'later'",
            [one, two],
          ],
          ['DROP TRIGGER workspace_change_threads_replace_insert', [one, two]],
          [addHidden('last', 'again'), [one]],
        ]

        for (const [change, expected] of steps) {
          external.exec(change)

          expect(yield* list(storage)).toEqual([...expected])
        }
      }),
    `
      ALTER TABLE threads ADD COLUMN origin_input TEXT;
      ALTER TABLE thread_starts ADD COLUMN origin_input TEXT;
      UPDATE threads SET origin_input = id;
      CREATE UNIQUE INDEX threads_origin_input ON threads (origin_input);
      CREATE UNIQUE INDEX thread_starts_origin_input ON thread_starts (origin_input);
      INSERT INTO projects VALUES ('/gone', NULL, 1);
    `,
  ))

test('a journal gap, a reset epoch, an expired base and an untracked write read every row again', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      yield* list(storage)

      const newest = '(SELECT max(sequence) FROM workspace_changes)'

      const trigger = external
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_schema WHERE name = 'workspace_change_threads_update'",
        )
        .get()

      if (!trigger) {
        return yield* Effect.die('Missing thread trigger')
      }

      const touchLast = "UPDATE threads SET title = title WHERE id = 'three'"

      const changes: ReadonlyArray<readonly [string, string]> = [
        [
          'Gap',
          `${renameTo('Gap')}; ${touchLast}; DELETE FROM workspace_changes WHERE sequence = ${newest} - 1`,
        ],
        [
          'Epoch',
          `${renameTo('Epoch')}; DELETE FROM workspace_changes WHERE sequence = ${newest}; ${touchLast}`,
        ],
        [
          'Expired',
          `${renameTo('Expired')};
          WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 4400)
          INSERT INTO workspace_changes (kind, id) SELECT 'Thread', 'three' FROM ids`,
        ],
        [
          'Untracked',
          `DROP TRIGGER workspace_change_threads_update; ${renameTo('Untracked')}; ${trigger.sql}; ${touchLast}`,
        ],
        ['Uncovered', `DROP TRIGGER workspace_change_threads_update; ${renameTo('Uncovered')}`],
        [
          'Still uncovered',
          `${renameTo('Still uncovered')};
          INSERT INTO thread_starts VALUES ('later', '{}', 1, NULL, 0); DELETE FROM thread_starts`,
        ],
      ]

      for (const [title, change] of changes) {
        external.exec(change)

        expect(yield* list(storage)).toEqual([
          `/a A one ${title}`,
          '/b B three Third',
          '/b B two Second',
        ])
      }
    }),
  ))

test('a list over the size limit is read whole until it fits again', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      const setModel = Effect.fnUntraced(function* (id: string, model: string) {
        const before = (yield* storage.workspaceSnapshot())?.rows

        external.run('UPDATE threads SET model = ? WHERE id = ?', [model, id])

        const after = yield* readRows(storage)

        expect(after.find((found) => found.id === id)?.model).toBe(model)

        return after[1] === before?.[1]
      })

      const reused = [
        yield* setModel('one', 'x'.repeat(4_300_000)),
        yield* setModel('two', 'After the patch that passed the limit'),
        yield* setModel('two', 'After a whole list over the limit'),
        yield* setModel('one', 'Short'),
        yield* setModel('two', 'After a list that fits'),
      ]

      expect(reused).toEqual([true, false, false, false, true])
    }),
  ))

test('a schema change between the version check and the read returns the whole list', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      yield* readRows(storage)

      const cache = { workspace: null, task: null }
      const before = readWorkspaceSnapshotWorker(external, cache, null)

      if (before?._tag !== 'WorkspaceSnapshot' || !before.snapshot.checkpoint) {
        return yield* Effect.die('Missing journaled list')
      }

      const trigger = external
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_schema WHERE name = 'workspace_change_threads_update'",
        )
        .get()

      external.exec(`
        DROP TRIGGER workspace_change_threads_update;
        ${renameTo('Untracked')};
        ${trigger?.sql};
        UPDATE threads SET title = title WHERE id = 'three'
      `)

      const after = readWorkspaceSnapshotWorker(external, cache, {
        schema: before.schema,
        checkpoint: before.snapshot.checkpoint,
      })

      expect(after?._tag === 'WorkspaceSnapshot' && after.snapshot.rows[0]?.title).toBe('Untracked')
    }),
  ))
