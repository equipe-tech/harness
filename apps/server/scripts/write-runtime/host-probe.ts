import { Database } from 'bun:sqlite'
import { isAbsolute, join } from 'node:path'

import { Effect, FileSystem, Schema } from 'effect'

import { makePoolProbe } from './pool-probe.ts'
import { makeTurnProbe } from './turn-probe.ts'

const cap = Schema.decodeUnknownSync(
  Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1024 })),
)(process.env.PHASE3A_WRITER_CAP ?? '16')

const directory = Schema.decodeUnknownSync(Schema.NonEmptyString)(process.env.PHASE3A_RAW)
const turns = makeTurnProbe()
const pool = makePoolProbe(turns.turn)

const open = Effect.gen(function* () {
  if (!isAbsolute(directory)) {
    throw new Error('PHASE3A_RAW must be an absolute path')
  }

  const fs = yield* FileSystem.FileSystem

  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

  if ((yield* fs.readDirectory(directory)).length) {
    throw new Error('PHASE3A_RAW must be empty')
  }

  yield* fs.writeFileString(join(directory, '.recording'), '', { flag: 'wx' })
})

const durableRows = (database: string, seed: number) => {
  using db = new Database(database, { readonly: true })

  return db
    .query(`SELECT thread_id, sequence, json_extract(payload, '$._tag') ||
    CASE WHEN json_type(payload, '$.nested') IS NOT NULL THEN ':nested' ELSE '' END, recorded_at
    FROM thread_events WHERE sequence > ? ORDER BY thread_id, sequence`)
    .values(seed)
}

const finish = Effect.fnUntraced(function* (database: string, seed: number) {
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
    version: 2,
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

  yield* fs.writeFileString(join(directory, 'main.json'), JSON.stringify(result), { flag: 'wx' })

  yield* fs.remove(join(directory, '.recording'))
})

export const hp = {
  cap,
  open,
  finish,
  identity: (worker: number) => ({ worker, hostOrigin: performance.timeOrigin, directory }),
  ...pool,
  ...turns,
}
