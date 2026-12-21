import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { Console, Effect, FileSystem, Schema } from 'effect'
import { Command, Flag } from 'effect/cli'

import { memoryBytes, memoryMetric } from './benchmark-memory.ts'
import { formats } from './event-encoding.ts'
import type { StorageFormat } from './event-encoding.ts'
import { expectedRows, measureStorage } from './event-storage-measures.ts'
import { fixtureWorkload, histories, storageWorkload } from './event-storage-workload.ts'
import { checkpoint, openStorage, replay, thread } from './event-storage.ts'
import { distribution, megabytes } from './thread-history-measures.ts'

const positive = Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0)))

const options = {
  turns: Flag.Int('turns').pipe(
    positive,
    Flag.withDefault(64),
    Flag.withDescription('Turns per synthetic history (default 64).'),
  ),
  rounds: Flag.Int('rounds').pipe(
    positive,
    Flag.withDefault(3),
    Flag.withDescription('Measured rounds after one warmup (default 3).'),
  ),
  histories: Flag.String('histories').pipe(
    Flag.withDefault(histories.join(',')),
    Flag.withDescription(`Comma-separated workload names (default ${histories.join(',')}).`),
  ),
  fixture: Flag.String('fixture').pipe(
    Flag.withDefault(''),
    Flag.withDescription('Read a JSON array of event batches from a file or - for stdin.'),
  ),
  reader: Flag.String('reader').pipe(Flag.withDefault(''), Flag.withHidden),
  format: Flag.String('format').pipe(Flag.withDefault('outputs-zstd'), Flag.withHidden),
  count: Flag.Int('count').pipe(positive, Flag.withDefault(1), Flag.withHidden),
}

const readFormat = Schema.decodeUnknownSync(Schema.Literals(formats))

const readHistory = Schema.decodeUnknownSync(Schema.Literals(histories))

const memoryResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      heapMiB: Schema.Number,
      footprintMiB: Schema.Number,
      peakMiB: Schema.Number,
    }),
  ),
)

const readMemory = (path: string, format: StorageFormat, count: number) => {
  using db = openStorage(path, true)

  Bun.gc(true)

  const before = memoryBytes()
  const rows = replay(db, format, 1, count)

  Bun.gc(true)

  const after = memoryBytes()

  if (rows.length !== count || rows.at(-1)?.sequence !== count) {
    throw new Error('Incomplete memory probe')
  }

  return {
    heapMiB: megabytes(after.heapUsed - before.heapUsed),
    footprintMiB: megabytes(after.rss - before.rss),
    peakMiB: megabytes(after.peakRss),
  }
}

const probeMemory = (path: string, format: StorageFormat, count: number) => {
  const result = Bun.spawnSync([
    process.execPath,
    import.meta.path,
    '--reader',
    path,
    '--format',
    format,
    '--count',
    String(count),
  ])

  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString())
  }

  return memoryResult(result.stdout.toString())
}

const initialize = (path: string) =>
  Effect.gen(function* () {
    yield* ThreadStore.use((store) => store.read(thread)).pipe(
      Effect.provide(ThreadStore.sqlite(path)),
      Effect.provide(threadDatabaseWorkers(path)),
    )

    using db = openStorage(path, false)

    checkpoint(db)

    return {
      sqlite: db.query('SELECT sqlite_version() AS version').get(),
      pageSize: db.query('PRAGMA page_size').get(),
      synchronous: db.query('PRAGMA synchronous').get(),
      schema: db.query('SELECT type, count(*) AS n FROM sqlite_schema GROUP BY type').all(),
    }
  })

type Sample = Awaited<ReturnType<typeof measureStorage>> & ReturnType<typeof probeMemory>

const summarize = (format: StorageFormat, samples: ReadonlyArray<Sample>) => {
  const [first] = samples

  if (
    !first ||
    samples.some(
      (sample) =>
        sample.databaseBytes !== first.databaseBytes || sample.walBytes !== first.walBytes,
    )
  ) {
    throw new Error(`Unstable storage size for ${format}`)
  }

  return {
    format,
    databaseBytes: first.databaseBytes,
    walBytes: first.walBytes,
    payloadBytes: first.payloads,
    blockBytes: first.blocks,
    appendMs: distribution(samples.map((sample) => sample.wallMs)),
    appendCpuMs: distribution(samples.map((sample) => sample.cpuMs)),
    commitUs: distribution(samples.flatMap((sample) => sample.commitsUs)),
    checkpointMs: distribution(samples.map((sample) => sample.checkpointMs)),
    firstReadMs: distribution(samples.map((sample) => sample.firstReadMs)),
    replayMs: distribution(samples.flatMap((sample) => sample.fullMs)),
    tailUs: distribution(samples.flatMap((sample) => sample.tailUs)),
    pointUs: distribution(samples.flatMap((sample) => sample.pointUs)),
    heapMiB: distribution(samples.map((sample) => sample.heapMiB)),
    footprintMiB: distribution(samples.map((sample) => sample.footprintMiB)),
    peakMiB: distribution(samples.map((sample) => sample.peakMiB)),
  }
}

const compare = (seed: string, batches: ReturnType<typeof storageWorkload>, rounds: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const expected = expectedRows(batches)
    const samples = new Map(formats.map((format) => [format, Array<Sample>()]))
    let projection: bigint | undefined

    const sample = (format: StorageFormat, warmup: boolean) =>
      Effect.gen(function* () {
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-event-bench-' })
        const path = join(root, 'events.sqlite')

        yield* fs.copyFile(seed, path)

        const run = yield* Effect.promise(() => measureStorage(path, format, batches, expected))

        projection ??= run.projection

        if (projection !== run.projection) {
          throw new Error(`${format} changed SQL results${warmup ? ' during warmup' : ''}`)
        }

        if (!warmup) {
          samples.get(format)?.push({ ...run, ...probeMemory(path, format, expected.length) })
        }
      }).pipe(Effect.scoped)

    for (let round = 0; round <= rounds; round++) {
      const offset = round % formats.length

      for (const format of [...formats.slice(offset), ...formats.slice(0, offset)]) {
        yield* sample(format, round === 0)
      }
    }

    return {
      events: expected.length,
      transactions: batches.length,
      results: Array.from(samples, ([format, runs]) => summarize(format, runs)),
    }
  })

const benchmark = Command.make(
  'event-storage',
  options,
  Effect.fnUntraced(function* (config) {
    const { turns, rounds, reader, fixture } = config

    if (reader) {
      const memory = readMemory(reader, readFormat(config.format), config.count)

      return yield* Console.log(JSON.stringify(memory))
    }

    const selected = config.histories.split(',')
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-event-seed-' })
    const seed = join(root, 'seed.sqlite')
    const schema = yield* initialize(seed)

    const file = fixture === '-' ? Bun.stdin : fixture && Bun.file(fixture)

    for (const history of file ? ['fixture'] : selected) {
      const batches = file
        ? fixtureWorkload(yield* Effect.promise(() => file.json()))
        : storageWorkload(readHistory(history), turns)

      const result = yield* compare(seed, batches, rounds)

      yield* Console.log(
        JSON.stringify({
          bun: Bun.version,
          revision: Bun.revision,
          platform: process.platform,
          arch: process.arch,
          memoryMetric,
          ...schema,
          history,
          turns: new Set(batches.map((batch) => batch.turn)).size,
          rounds,
          ...result,
        }),
      )
    }
  }),
)

await Command.runWith(benchmark, { version: '1' })(Bun.argv.slice(2)).pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.runPromise,
)
