import { constants, Database } from 'bun:sqlite'
import { join } from 'node:path'

import { Effect, FileSystem, Option, Schema } from 'effect'

const mebibyte = 1024 * 1024
const indexByteLimit = mebibyte
const stateByteLimit = 32 * mebibyte
const rootRowLimit = 100_000

const pathExists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path)).pipe(
    Effect.orElseSucceed(() => false),
  )

const queryRows = (path: string, logged: boolean, query: string, limit: number) => {
  const url = Bun.pathToFileURL(path)

  if (!logged) {
    url.searchParams.set('immutable', '1')
  }

  const database = new Database(
    url.href,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  )

  try {
    database.run('PRAGMA busy_timeout = 100')

    return database.query(query).all(limit)
  } finally {
    database.close()
  }
}

const readRows = Effect.fnUntraced(function* (path: string, query: string, limit: number) {
  const logged = yield* pathExists(`${path}-wal`)

  if (logged && !(yield* pathExists(`${path}-shm`))) {
    return []
  }

  return yield* Effect.try(() => queryRows(path, logged, query, limit)).pipe(
    Effect.orElseSucceed(() => []),
  )
})

const RootRow = Schema.Struct({ id: Schema.String, path: Schema.String })

const decodeRoot = Schema.decodeUnknownOption(RootRow)

export type ProjectRoots = ReadonlyMap<string, string>

export const codexProjectRoots = (home: string) =>
  readRows(
    join(home, 'state_5.sqlite'),
    `SELECT threads.id AS id, project_roots.path AS path
     FROM threads JOIN project_roots ON project_roots.project_id = threads.project_id
     ORDER BY threads.rowid DESC, project_roots.position LIMIT ?`,
    rootRowLimit,
  ).pipe(
    Effect.map((rows) => {
      const roots = new Map<string, string>()

      for (const { id, path } of rows.flatMap((row) => Option.toArray(decodeRoot(row)))) {
        if (path.trim() !== '' && !roots.has(id)) {
          roots.set(id, path)
        }
      }

      return roots
    }),
  )

const Entries = Schema.Record(Schema.String, Schema.Unknown)

const assignments = 'thread-project-assignments'
const projects = 'local-projects'

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ [assignments]: Entries, [projects]: Entries })),
)

const decodeRows = Schema.decodeUnknownOption(
  Schema.Struct({
    [assignments]: Schema.fromJsonString(Entries),
    [projects]: Schema.fromJsonString(Entries),
  }),
)

const decodeSetting = Schema.decodeUnknownOption(
  Schema.Struct({ key: Schema.String, value: Schema.Unknown }),
)

const decodeAssignment = Schema.decodeUnknownOption(
  Schema.Struct({ projectKind: Schema.Literal('local'), projectId: Schema.String }),
)

const decodeProject = Schema.decodeUnknownOption(
  Schema.Struct({ rootPaths: Schema.Array(Schema.String) }),
)

const desktopDatabase = (path: string) =>
  readRows(
    path,
    `SELECT key, value FROM settings
     WHERE scope = 'global' AND key IN ('${assignments}', '${projects}') AND length(value) <= ?`,
    stateByteLimit,
  ).pipe(
    Effect.map((rows) =>
      decodeRows(
        Object.fromEntries(
          rows
            .flatMap((row) => Option.toArray(decodeSetting(row)))
            .map(({ key, value }) => [key, value]),
        ),
      ),
    ),
  )

const desktopFile = (path: string) =>
  Effect.tryPromise(async () => {
    const file = Bun.file(path)

    const info = await file.stat()

    return info.isFile() && info.size <= stateByteLimit ? await file.text() : ''
  }).pipe(
    Effect.map(decodeJson),
    Effect.orElseSucceed(() => Option.none()),
  )

export const codexDesktopRoots = Effect.fnUntraced(function* (home: string) {
  const database = join(home, '.codex-global-state.sqlite')

  const state = (yield* pathExists(database))
    ? yield* desktopDatabase(database)
    : yield* desktopFile(join(home, '.codex-global-state.json'))

  return Option.match(state, {
    onNone: () => new Map<string, string>(),
    onSome: (saved) => {
      const local = new Map(Object.entries(saved[projects]))

      return new Map(
        Object.entries(saved[assignments]).flatMap(([thread, value]) =>
          decodeAssignment(value).pipe(
            Option.flatMap(({ projectId }) => decodeProject(local.get(projectId))),
            Option.flatMapNullishOr(({ rootPaths }) =>
              rootPaths.find((root) => root.trim() !== ''),
            ),
            Option.map((root): readonly [string, string] => [thread, root]),
            Option.toArray,
          ),
        ),
      )
    },
  })
})

const decodeName = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, thread_name: Schema.String })),
)

const namesIn = (contents: string) =>
  new Map(
    contents
      .split('\n')
      .flatMap((line) => Option.toArray(decodeName(line)))
      .map((entry): readonly [string, string] => [entry.id, entry.thread_name.trim()])
      .filter(([, name]) => name !== ''),
  )

export const codexThreadNames = (home: string): Effect.Effect<ReadonlyMap<string, string>> =>
  Effect.tryPromise(async () => {
    const file = Bun.file(join(home, 'session_index.jsonl'))

    const { size } = await file.stat()

    const start = Math.max(0, size - indexByteLimit - 1)

    const contents = await file.slice(start).text()

    return namesIn(start > 0 ? contents.slice(contents.indexOf('\n') + 1) : contents)
  }).pipe(Effect.orElseSucceed(() => new Map()))
