import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { localDatabase } from '@harness/server/local-connection'
import { withLocalServer } from '@harness/server/local-server'
import { Effect, Queue, Stream } from 'effect'

import { connectDesktop } from './desktop-server.ts'
import { disposableDatabase } from './disposable-database.fixture.ts'
import { readReply } from './update-reply.fixture.ts'

const slowUpdate = Effect.gen(function* () {
  using other = new Database(yield* localDatabase)

  yield* withLocalServer(() => Effect.sync(() => other.run('DROP INDEX thread_events_requests')))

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
      Effect.provide(disposableDatabase),
      Effect.provide(BunServices.layer),
      Effect.timeout('30 seconds'),
    ),
  )
}, 35_000)

test('the desktop hears about a slow history update before it receives the pairing link', () => {
  expect(replies).toEqual([{ updating: true }, { updating: false }, { owned: true }])
})
