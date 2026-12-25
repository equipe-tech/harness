import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { ConfigProvider, Effect, FileSystem, Queue, Schema, Stream } from 'effect'

import { connectDesktop } from './desktop-server.ts'

const database = ConfigProvider.layer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return ConfigProvider.fromEnvRecord({
      HARNESS_DATABASE: join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite'),
      HARNESS_PORT: '0',
    })
  }),
)

const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ updating: Schema.Boolean }),
      Schema.Struct({ owned: Schema.Boolean }),
    ]),
  ),
)

const slowUpdate = Effect.gen(function* () {
  yield* withLocalServer(() => Effect.void)

  using other = new Database(yield* localDatabase)

  other.run('DROP INDEX thread_events_requests')

  other.run('BEGIN IMMEDIATE')

  const replies = yield* Queue.unbounded<string>()

  const input = Stream.make('connect\n').pipe(Stream.encodeText, Stream.concat(Stream.never))

  yield* connectDesktop(input, Bun.main, (line) => Queue.offer(replies, line)).pipe(
    Effect.forkScoped,
  )

  const reply = Effect.map(Queue.take(replies), readReply)
  const started = yield* reply

  other.run('COMMIT')

  return [started, yield* reply, yield* reply]
})

let replies: Effect.Success<typeof slowUpdate>

beforeAll(async () => {
  replies = await Effect.runPromise(
    slowUpdate.pipe(
      Effect.scoped,
      Effect.provide(database),
      Effect.provide(BunServices.layer),
      Effect.timeout('30 seconds'),
    ),
  )
}, 35_000)

test('the desktop hears about a slow history update before it receives the pairing link', () => {
  expect(replies).toEqual([{ updating: true }, { updating: false }, { owned: true }])
})
