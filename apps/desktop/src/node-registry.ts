import { dlopen } from 'bun:ffi'
import { Database, SQLiteError } from 'bun:sqlite'
import { join, resolve } from 'node:path'

import { EnvironmentId } from '@harness/contracts/ids'
import {
  claimPrivateFile,
  inspectUserFile,
  requirePrivateDirectory,
} from '@harness/server/private-file'
import { Data, Effect, FileSystem, Option, Predicate, Schedule, Schema } from 'effect'

import { SshPairing, SshRoute } from './ssh-pairing.ts'

export class NodeRegistryError extends Data.TaggedError('NodeRegistryError')<{
  readonly reason:
    | 'Unsafe'
    | 'Storage'
    | 'Corrupt'
    | 'InvalidDestination'
    | 'Duplicate'
    | 'NotFound'
    | 'EnvironmentMismatch'
    | 'Conflict'
}> {}

const Entry = Schema.Struct({
  ssh: SshRoute,
  server: SshPairing,
  revision: Schema.String.check(Schema.isUUID(4)),
})

type Entry = typeof Entry.Type

type Destination = Omit<Entry, 'revision'>

type Registered = Pick<Entry, 'revision'> & Pick<Entry['server'], 'environment'>

const strict = { onExcessProperty: 'error' } as const
const stored = Schema.fromJsonString(Entry)
const decode = Schema.decodeUnknownSync(Schema.Struct({ id: EnvironmentId, entry: stored }), strict)
const encode = Schema.encodeOption(stored, strict)
const sameEntry = Schema.toEquivalence(Entry)

const storageError = (error: unknown) => {
  if (error instanceof NodeRegistryError) {
    return error
  }

  if (Predicate.isTagged(error, 'UntrustedServerFile')) {
    return new NodeRegistryError({ reason: 'Unsafe' })
  }

  const corrupt =
    Schema.isSchemaError(error) ||
    (error instanceof SQLiteError &&
      ['SQLITE_NOTADB', 'SQLITE_CORRUPT', 'SQLITE_ERROR'].includes(error.code ?? ''))

  return new NodeRegistryError({ reason: corrupt ? 'Corrupt' : 'Storage' })
}

const busy = (error: unknown) =>
  error instanceof SQLiteError && error.code?.startsWith('SQLITE_BUSY') === true

const contention = Schedule.max([Schedule.spaced('25 millis'), Schedule.during('2 seconds')])

const publishRegistry = (draft: string, file: string) => {
  const encoder = new TextEncoder()
  const source = encoder.encode(`${draft}\0`)
  const target = encoder.encode(`${file}\0`)

  if (process.platform === 'darwin') {
    const library = dlopen('libSystem.B.dylib', {
      renamex_np: { args: ['ptr', 'ptr', 'u32'], returns: 'int' },
    })

    try {
      const exclusive = 4

      return library.symbols.renamex_np(source, target, exclusive) === 0
    } finally {
      library.close()
    }
  }

  const library = dlopen('libc.so.6', {
    renameat2: { args: ['int', 'ptr', 'int', 'ptr', 'u32'], returns: 'int' },
  })

  try {
    const atCwd = -100
    const noReplace = 1

    return library.symbols.renameat2(atCwd, source, atCwd, target, noReplace) === 0
  } finally {
    library.close()
  }
}

const initialize = Effect.fnUntraced(function* (directory: string, file: string) {
  const fs = yield* FileSystem.FileSystem
  const draft = join(yield* fs.makeTempDirectoryScoped({ directory }), 'nodes.sqlite')

  yield* claimPrivateFile(draft)

  yield* Effect.try(() => {
    using db = new Database(draft, { readwrite: true })

    db.run('CREATE TABLE nodes (id TEXT NOT NULL PRIMARY KEY, entry TEXT NOT NULL)')
  })

  const published = yield* Effect.try(() => publishRegistry(draft, file))

  if (!published && !(yield* fs.exists(file))) {
    return yield* new NodeRegistryError({ reason: 'Storage' })
  }
}, Effect.scoped)

const inspect = Effect.fnUntraced(function* (file: string, create: boolean) {
  const info = yield* inspectUserFile(file, create).pipe(
    Effect.retry({
      while: (error) => error._tag === 'PlatformError' && error.reason._tag === 'AlreadyExists',
      times: 3,
    }),
  )

  if (info && ((info.mode & 0o077) !== 0 || !Option.contains(info.nlink, 1n))) {
    return yield* new NodeRegistryError({ reason: 'Unsafe' })
  }

  return info !== undefined
})

const prepare = Effect.fnUntraced(function* (directory: string, create: boolean) {
  if (resolve(directory) !== directory || /\p{Cc}/u.test(directory)) {
    return yield* new NodeRegistryError({ reason: 'Unsafe' })
  }

  const file = join(directory, 'nodes.sqlite')
  const exists = yield* inspect(file, create)

  yield* requirePrivateDirectory(directory)

  for (const suffix of ['-journal', '-wal', '-shm']) {
    const companion = yield* inspect(file + suffix, false)

    if (companion && !exists && !(yield* inspect(file, false))) {
      return yield* new NodeRegistryError({ reason: 'Corrupt' })
    }
  }

  if (!exists) {
    if (!create) {
      return undefined
    }

    yield* initialize(directory, file)

    if (!(yield* inspect(file, false))) {
      return yield* new NodeRegistryError({ reason: 'Storage' })
    }
  }

  return file
})

const unpack = (row: unknown) => {
  const { id, entry } = decode(row)

  if (entry.server.environment.id !== id) {
    throw new NodeRegistryError({ reason: 'Corrupt' })
  }

  return entry
}

const lookup = (db: Database, id: EnvironmentId) => {
  const row = db.query('SELECT id, entry FROM nodes WHERE id = ?').get(id)

  return row === null ? undefined : unpack(row)
}

const save = (
  db: Database,
  { ssh, server }: Destination,
  revision: string = crypto.randomUUID(),
) => {
  const entry = encode({ ssh, server, revision })

  if (Option.isNone(entry)) {
    throw new NodeRegistryError({ reason: 'InvalidDestination' })
  }

  db.run(
    'INSERT INTO nodes (id, entry) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET entry = excluded.entry',
    [server.environment.id, entry.value],
  )
}

export const nodeRegistry = (directory: string) => {
  const access = <A>(operation: 'Read' | 'Add' | 'Change', run: (db: Database) => A) =>
    Effect.gen(function* () {
      const create = operation === 'Add'

      const file = yield* prepare(directory, create).pipe(
        Effect.catchIf(
          (error) => !create && error._tag === 'PlatformError' && error.reason._tag === 'NotFound',
          () => Effect.succeed(undefined),
        ),
        Effect.mapError(storageError),
      )

      if (!file) {
        return yield* new NodeRegistryError({ reason: 'NotFound' })
      }

      return yield* Effect.try({
        try: () => {
          using db = new Database(file, { readwrite: true })

          db.run('PRAGMA busy_timeout = 0; PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON')

          return operation === 'Read' ? run(db) : db.transaction(run).immediate(db)
        },
        catch: (error) => error,
      }).pipe(Effect.retry({ while: busy, schedule: contention }), Effect.mapError(storageError))
    })

  const registrations = <A>(select: (records: ReadonlyArray<Registered>) => A) =>
    access('Read', (db) =>
      select(
        db
          .query('SELECT id, entry FROM nodes ORDER BY rowid')
          .all()
          .map((row) => {
            const { server, revision } = unpack(row)

            return { environment: server.environment, revision }
          }),
      ),
    ).pipe(
      Effect.catchIf(
        ({ reason }) => reason === 'NotFound',
        () => Effect.sync(() => select([])),
      ),
    )

  return {
    registrations,
    list: registrations((records) => records.map(({ environment }) => environment)),
    get: (id: EnvironmentId) =>
      access('Read', (db) => {
        const entry = lookup(db, id)

        if (!entry) {
          throw new NodeRegistryError({ reason: 'NotFound' })
        }

        return entry
      }),
    add: (destination: Destination) =>
      access('Add', (db) => {
        if (lookup(db, destination.server.environment.id)) {
          throw new NodeRegistryError({ reason: 'Duplicate' })
        }

        save(db, destination)
      }),
    replace: (previous: Entry, destination: Destination, revision?: string) =>
      access('Change', (db) => {
        const id = previous.server.environment.id

        if (id !== destination.server.environment.id) {
          throw new NodeRegistryError({ reason: 'EnvironmentMismatch' })
        }

        const current = lookup(db, id)

        if (!current || !sameEntry(current, previous)) {
          throw new NodeRegistryError({ reason: 'Conflict' })
        }

        save(db, destination, revision)
      }),
    remove: (id: EnvironmentId) =>
      access('Change', (db) => {
        if (!lookup(db, id)) {
          throw new NodeRegistryError({ reason: 'NotFound' })
        }

        db.run('DELETE FROM nodes WHERE id = ?', [id])
      }),
  }
}
