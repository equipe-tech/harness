import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ConfigProvider, Effect, FileSystem } from 'effect'
import { Reactivity } from 'effect/reactivity'

import type { databasePool } from '../../../../packages/agent-loop/src/database-pool.ts'
import { makeResidentHistory } from '../../../../packages/agent-loop/src/resident-history.ts'
import { WriterOperation } from '../../../../packages/agent-loop/src/thread-database.ts'
import { hp } from './host-probe.ts'
import { stageModule } from './staged-module.fixture.ts'

const stagedWriter = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const worker = yield* stageModule('packages/agent-loop/src/database-worker.ts')
  const { directory, file } = yield* stageModule('packages/agent-loop/src/database-pool.ts')

  const { databasePool: pool }: { databasePool: typeof databasePool } = yield* Effect.promise(
    () => import(file),
  )

  const env = { PHASE3A_RAW: join(directory, 'raw') }

  yield* hp.open.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

  const resident = yield* makeResidentHistory(1024)

  const replies: Array<string> = []

  const start = () => {
    const instance = new Worker(Bun.pathToFileURL(worker.file))

    instance.addEventListener('message', (event: MessageEvent<{ _tag: string }>) => {
      replies.push(event.data._tag)
    })

    return instance
  }

  const results = yield* Effect.gen(function* () {
    const writer = yield* pool(
      join(directory, 'database.sqlite'),
      false,
      start,
      undefined,
      undefined,
      resident.activity,
    )

    yield* writer.sql`CREATE TABLE observations (value INTEGER)`

    const initial = resident.coverage()

    yield* writer.sql`INSERT INTO observations VALUES (42)`.pipe(
      Effect.provideService(WriterOperation, 'Observation'),
    )

    const preserved = initial === resident.coverage()
    const rows = yield* writer.sql`SELECT value FROM observations`

    return { rows, preserved, invalidated: initial !== resident.coverage() }
  }).pipe(Effect.scoped)

  const trace = hp.poolSnapshot()
  const body = yield* fs.readFileString(join(env.PHASE3A_RAW, 'worker-1.json'))

  return { ...results, trace, body, replies }
})

let result: Effect.Success<typeof stagedWriter>

beforeAll(async () => {
  result = await stagedWriter.pipe(
    Effect.scoped,
    Effect.provide(Reactivity.layer),
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('an observation uses the SQL writer without invalidating resident history or labeling the next lease', () => {
  expect(result).toMatchObject({
    rows: [{ value: 42 }],
    preserved: true,
    invalidated: true,
    trace: {
      leases: [
        { writerOperation: 'SQL' },
        { writerOperation: 'Observation' },
        { writerOperation: 'SQL' },
      ],
      messages: [
        { tag: 'Query', reader: false, lease: 0 },
        { tag: 'Query', reader: false, lease: 1 },
        { tag: 'Query', reader: false, lease: 2 },
        { tag: 'Close' },
      ],
      batches: [],
    },
  })
})

test('closing the transformed pool saves the same query that the host acknowledged', () => {
  const query = result.trace.messages.findLast(({ tag }) => tag === 'Query')

  expect(result.replies.slice(-2)).toEqual(['Closed', 'TraceSaved'])
  expect(result.rows).toEqual([{ value: 42 }])
  expect(query).toMatchObject({ worker: 1, id: 3, reply: 'Query' })
  expect(result.trace.messages.at(-1)).toMatchObject({ worker: 1, tag: 'Close', reply: 'Closed' })

  expect(JSON.parse(result.body)).toMatchObject({
    worker: query?.worker,
    requests: expect.arrayContaining([
      expect.objectContaining({
        id: query?.id,
        tag: 'Query',
        sqlSpans: [[expect.any(Number), expect.any(Number)]],
      }),
    ]),
  })
})
