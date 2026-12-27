import { Database } from 'bun:sqlite'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { Config, Effect, FileSystem, Option, Schema } from 'effect'

import { makePoolProbe } from './pool-probe.ts'
import { makeTurnProbe } from './turn-probe.ts'

const settings = Config.all({
  directory: Config.schema(Schema.NonEmptyString, 'PHASE3A_RAW'),
  cap: Config.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 })),
    'PHASE3A_WRITER_CAP',
  ).pipe(Config.withDefault(16)),
})

let recording: { directory: string; cap: number } | undefined
const turns = makeTurnProbe()
const pool = makePoolProbe(turns.turn)

const session = () => {
  if (!recording) {
    throw new Error('No active runtime recording')
  }

  return recording
}

const open = Effect.gen(function* () {
  if (recording) {
    throw new Error('Runtime recording already started')
  }

  const config = yield* settings
  const { directory } = config

  if (!isAbsolute(directory)) {
    throw new Error('PHASE3A_RAW must be an absolute path')
  }

  const fs = yield* FileSystem.FileSystem

  const parent = yield* fs.realPath(dirname(directory))
  const info = yield* fs.stat(parent)
  const user = process.getuid?.()

  if (user === undefined || Option.getOrUndefined(info.uid) !== user || (info.mode & 0o077) !== 0) {
    throw new Error('PHASE3A_RAW requires a private parent directory owned by the current user')
  }

  const path = join(parent, basename(directory))

  yield* fs.makeDirectory(path, { mode: 0o700 })

  yield* fs.writeFileString(join(path, '.recording'), '', { flag: 'wx', mode: 0o600 })

  recording = { ...config, directory: path }
})

const durableRows = (database: string, seed: number) => {
  using db = new Database(database, { readonly: true })

  return db
    .query(`SELECT thread_id, sequence, json_extract(payload, '$._tag') ||
    CASE WHEN json_type(payload, '$.nested') IS NOT NULL THEN ':nested' ELSE '' END, recorded_at
    FROM thread_events WHERE sequence > ? ORDER BY thread_id, sequence`)
    .values(seed)
}

const finish = Effect.fnUntraced(function* (
  database: string,
  seed: number,
  roster: ReadonlyArray<string>,
) {
  const { directory, cap } = session()
  const fs = yield* FileSystem.FileSystem
  const snapshot = pool.poolSnapshot()

  const closed = new Set(
    snapshot.messages.filter(({ reply }) => reply === 'Closed').map(({ worker }) => worker),
  )

  for (let id = 1; id <= snapshot.workers; id++) {
    if (!closed.has(id) || !(yield* fs.exists(join(directory, `worker-${id}.json`)))) {
      throw new Error(`Missing trace for worker ${id}`)
    }
  }

  if (snapshot.messages.some((message) => message.ack === undefined)) {
    throw new Error('Missing database acknowledgement')
  }

  const result = {
    version: 3,
    roster,
    unit: 'ms',
    cap,
    seed,
    compiled: Bun.isStandaloneExecutable,
    argv: Bun.argv.slice(2),
    origin: performance.timeOrigin,
    durable: durableRows(database, seed),
    ...turns.snapshot(),
    ...snapshot,
  }

  yield* fs.writeFileString(join(directory, 'main.json'), JSON.stringify(result), {
    flag: 'wx',
    mode: 0o600,
  })

  yield* fs.remove(join(directory, '.recording'))
})

export const hp = {
  get cap() {
    return session().cap
  },
  open,
  finish,
  identity: (worker: number) => ({
    worker,
    hostOrigin: performance.timeOrigin,
    directory: session().directory,
  }),
  ...pool,
  ...turns,
}
