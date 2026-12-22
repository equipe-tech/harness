import { tmpdir } from 'node:os'
import { basename, dirname } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, Console, FileSystem, Schema } from 'effect'
import { Command, Flag } from 'effect/cli'
import { Reactivity } from 'effect/reactivity'
import { Statement } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { databasePool } from '../../../packages/agent-loop/src/database-pool.ts'
import { makeThreadHistoryCache } from '../../../packages/agent-loop/src/thread-history-cache.ts'
import { memoryBytes, memoryMetric } from './benchmark-memory.ts'
import { histories } from './event-storage-workload.ts'
import { thread } from './event-storage.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'
import { fingerprint, openFixture, pairedFixtures, project } from './memory-replay.fixture.ts'
import {
  distribution,
  megabytes,
  pairedSavings,
  processTime,
  quantile,
  round,
} from './thread-history-measures.ts'

const options = {
  turns: Flag.Int('turns').pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 9, maximum: 1024 }))),
    Flag.withDefault(128),
  ),
  keep: Flag.Int('keep').pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
    Flag.withDefault(8),
  ),
  suffix: Flag.Int('suffix').pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 }))),
    Flag.withDefault(0),
  ),
  rounds: Flag.Int('rounds').pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
    Flag.withDefault(40),
  ),
  restarts: Flag.Int('restarts').pipe(Flag.withSchema(Schema.Natural), Flag.withDefault(9)),
  history: Flag.Literals('history', histories).pipe(Flag.withDefault('history')),
}

type Trial = 'replay' | 'snapshot'

type Fixture = Effect.Success<ReturnType<typeof pairedFixtures>>['fixture']

type Open = Effect.Success<ReturnType<typeof openFixture>>

const read = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, measureMemory: boolean) {
  const cache = yield* makeThreadHistoryCache(sql)

  if (measureMemory) {
    yield* sql`SELECT 1 FROM sqlite_schema LIMIT 1`

    memoryBytes()

    Bun.gc(true)
  }

  const before = memoryBytes()
  const usage = processTime()
  const events = yield* cache.readForRun(thread)
  const loaded = performance.now()
  const projection = project(events)
  const fold = round(performance.now() - loaded)
  const duration = usage()

  if (measureMemory) {
    Bun.gc(true)
  }

  const after = memoryBytes()
  const repeat = performance.now()
  const warm = project(yield* cache.readForRun(thread))
  const hot = round(performance.now() - repeat)

  if (warm.messages.length !== projection.messages.length) {
    throw new Error('Repeated context changed')
  }

  return {
    events,
    projection,
    sample: {
      ...duration,
      fold,
      hot,
      heapMiB: megabytes(after.heapUsed - before.heapUsed),
      footprintMiB: megabytes(after.rss - before.rss),
      peakMiB: megabytes(after.peakRss),
    },
  }
})

const Sample = Schema.Struct({
  wallMs: Schema.Finite,
  cpuMs: Schema.Finite,
  fold: Schema.Finite,
  hot: Schema.Finite,
  heapMiB: Schema.Finite,
  footprintMiB: Schema.Finite,
  peakMiB: Schema.Finite,
})

type Sample = typeof Sample.Type

const verify = (
  result: Effect.Success<ReturnType<typeof read>>,
  fixture: Pick<Fixture, 'events' | 'expected'>,
) => {
  if (
    fingerprint(result.projection) !== fixture.expected ||
    fingerprint(result.events) !== fixture.events
  ) {
    throw new Error('The restored events or loop projections disagree')
  }
}

const confirmPath = Effect.fnUntraced(function* (db: Open, mode: Trial, fixture: Fixture) {
  const { counts, transformer } = makeHistoryStatementCounter()

  const result = yield* read(db.reader, false).pipe(
    Effect.provideService(Statement.CurrentTransformer, transformer),
    Effect.scoped,
  )

  verify(result, fixture)

  if (
    counts.restore !== (mode === 'snapshot' ? 1 : 0) ||
    counts.load !== 1 ||
    counts.tail !== 1 ||
    counts.full
  ) {
    throw new Error(`Unexpected ${mode} path ${JSON.stringify(counts)}`)
  }

  return counts
})

const Child = Schema.fromJsonString(
  Schema.Struct({
    mode: Schema.Literals(['replay', 'snapshot']),
    path: Schema.NonEmptyString,
    expected: Schema.NonEmptyString,
    events: Schema.NonEmptyString,
  }),
)

const runChild = Effect.gen(function* () {
  const input = yield* Schema.decodeUnknownEffect(Child)(
    yield* Effect.promise(() => Bun.stdin.text()),
  )

  const fs = yield* FileSystem.FileSystem
  const path = yield* fs.realPath(input.path)
  const root = dirname(path)

  if (
    dirname(root) !== (yield* fs.realPath(tmpdir())) ||
    !basename(root).startsWith('harness-memory-replay-') ||
    basename(path) !== `${input.mode}.sqlite`
  ) {
    throw new Error('Expected a disposable fixture')
  }

  const { sql } = yield* databasePool(path, true).pipe(Effect.provide(Reactivity.layer))
  const result = yield* read(sql, true)

  verify(result, input)

  yield* Console.log(JSON.stringify(result.sample))
})

const decodeSample = Schema.decodeUnknownSync(Schema.fromJsonString(Sample))

const restart = (mode: Trial, path: string, { expected, events }: Fixture) => {
  const result = Bun.spawnSync([process.execPath, import.meta.path, '--read-once'], {
    stdin: Buffer.from(JSON.stringify({ mode, path, expected, events })),
  })

  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString())
  }

  return decodeSample(result.stdout.toString().trim())
}

const metrics = (samples: ReadonlyArray<Sample>, isolated: boolean) => {
  const field = (key: keyof Sample) => distribution(samples.map((sample) => sample[key]))

  return {
    wallMs: field('wallMs'),
    cpuMs: field('cpuMs'),
    projectionMs: field('fold'),
    warmMs: field('hot'),
    ...(isolated && {
      heapMiB: field('heapMiB'),
      footprintMiB: field('footprintMiB'),
      peakMiB: field('peakMiB'),
    }),
  }
}

const pairs = (isolated: boolean) => {
  const replay: Array<Sample> = []
  const snapshot: Array<Sample> = []

  const add = (mode: Trial, sample: Sample) => {
    if (mode === 'snapshot') {
      snapshot.push(sample)
    } else {
      replay.push(sample)
    }
  }

  const speedup = (key: 'wallMs' | 'cpuMs') => {
    const median = (samples: ReadonlyArray<Sample>) =>
      quantile(
        samples.map((sample) => sample[key]),
        0.5,
      )

    const restored = median(snapshot)

    return restored > 0 ? round(median(replay) / restored) : 'below timer resolution'
  }

  const summary = () => {
    const baseline = metrics(replay, isolated)
    const restored = metrics(snapshot, isolated)

    return {
      replay: baseline,
      snapshot: restored,
      speedup: speedup('wallMs'),
      cpuSpeedup: speedup('cpuMs'),
      ...pairedSavings(
        replay.map(({ wallMs }) => wallMs),
        snapshot.map(({ wallMs }) => wallMs),
      ),
    }
  }

  return { add, summary }
}

const order = (i: number): ReadonlyArray<Trial> =>
  i % 2 === 0 ? ['replay', 'snapshot'] : ['snapshot', 'replay']

const interleave = Effect.fnUntraced(function* (
  { paths, fixture }: Effect.Success<ReturnType<typeof pairedFixtures>>,
  rounds: number,
) {
  const db = {
    replay: yield* openFixture(paths.replay),
    snapshot: yield* openFixture(paths.snapshot),
  }

  const checks = {
    replay: yield* confirmPath(db.replay, 'replay', fixture),
    snapshot: yield* confirmPath(db.snapshot, 'snapshot', fixture),
  }

  const samples = pairs(false)

  for (let i = -7; i < rounds; i++) {
    for (const mode of order(i)) {
      const { reader } = db[mode]
      const { sample, events, projection } = yield* Effect.scoped(read(reader, false))

      if (events.length !== fixture.count || projection.messages.length !== fixture.messages) {
        throw new Error('Incomplete replay')
      }

      if (i >= 0) {
        samples.add(mode, sample)
      }
    }
  }

  return { checks, interleaved: samples.summary() }
})

const benchmark = Command.make(
  'memory-replay',
  options,
  Effect.fnUntraced(function* ({ turns, rounds, history, restarts, suffix, keep }) {
    const setup = yield* pairedFixtures(history, turns, suffix, keep)
    const comparison = yield* Effect.scoped(interleave(setup, rounds))
    const isolated = pairs(true)

    for (let i = 0; i < restarts; i++) {
      for (const mode of order(i)) {
        isolated.add(mode, restart(mode, setup.paths[mode], setup.fixture))
      }
    }

    yield* Console.log(
      JSON.stringify({
        bun: Bun.revision,
        memoryMetric,
        fixture: setup.fixture,
        ...comparison,
        ...(restarts && { isolated: isolated.summary() }),
      }),
    )
  }),
)

const program =
  Bun.argv[2] === '--read-once'
    ? runChild
    : Command.runWith(benchmark, { version: '1' })(Bun.argv.slice(2))

await program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)
