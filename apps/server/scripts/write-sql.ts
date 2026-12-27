import { Database } from 'bun:sqlite'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Console, Effect, FileSystem, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'

import { summarizeRuns } from './write-sql/arm-contrasts.ts'
import { balancedBlocks } from './write-sql/balanced-blocks.ts'
import { arms, readCensus } from './write-sql/thread-event-schema.ts'
import { traceDirectory } from './write-sql/trace-directory.ts'
import { probes, replayTrace, synchronousLevels } from './write-sql/trace-replay.ts'
import { checkpointPolicies } from './write-sql/wal-checkpoints.ts'
import { loadTrace, openImage } from './write-sql/writer-trace.ts'

const engine = () => {
  using db = new Database(':memory:')

  const [version, source] =
    db.query('SELECT sqlite_version(), sqlite_source_id()').values()[0] ?? []

  return {
    bun: Bun.version,
    sqlite: String(version),
    source_id: String(source),
    platform: `${process.platform}-${process.arch}`,
  }
}

const print = <Line extends object>(value: Line) => Console.log(JSON.stringify(value))

const census = Command.make(
  'census',
  {
    snapshot: Argument.String('snapshot').pipe(
      Argument.withDescription('A checkpointed database copy.'),
    ),
  },
  Effect.fnUntraced(function* ({ snapshot }) {
    const fs = yield* FileSystem.FileSystem

    if (yield* fs.exists(`${snapshot}-wal`)) {
      return yield* Effect.fail(
        new Error(`${snapshot} has a WAL file. Copy a checkpointed snapshot.`),
      )
    }

    using db = openImage(yield* fs.readFile(snapshot))

    yield* print({ snapshot, engine: engine(), ...readCensus(db) })
  }),
)

const plan = Command.make('plan', {}, () =>
  Effect.forEach(
    balancedBlocks(),
    ({ block, position, arm }) => Console.log(`${block} ${position} ${arm}`),
    { discard: true },
  ),
)

const natural = Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))

const replay = Command.make(
  'replay',
  {
    trace: Flag.String('trace').pipe(Flag.withDescription('The file from WRITE_SQL_CAPTURE.')),
    arm: Flag.Literals('arm', arms),
    block: Flag.Int('block').pipe(natural, Flag.withDefault(0)),
    position: Flag.Int('position').pipe(natural, Flag.withDefault(0)),
    probe: Flag.Literals('probe', probes).pipe(
      Flag.withDefault('transaction'),
      Flag.withDescription('Time whole transactions, or also every statement in them.'),
    ),
    checkpoint: Flag.Literals('checkpoint', checkpointPolicies).pipe(
      Flag.withDefault('auto'),
      Flag.withDescription(
        'Move periodic checkpoints inside COMMIT, after COMMIT, or disable them.',
      ),
    ),
    synchronous: Flag.Literals('synchronous', synchronousLevels).pipe(Flag.withDefault('default')),
    rollbacks: Flag.Int('rollbacks').pipe(
      natural,
      Flag.withDefault(0),
      Flag.withDescription('Shared transactions to roll back member by member after the replay.'),
    ),
    directory: Flag.String('directory').pipe(
      Flag.withDefault(''),
      Flag.withDescription('Volume for the disposable database. Defaults to the system one.'),
    ),
  },
  Effect.fnUntraced(function* ({ trace: path, arm, block, position, directory, ...settings }) {
    const fs = yield* FileSystem.FileSystem

    const root = yield* traceDirectory(directory, 'harness-write-sql-')

    const trace = loadTrace(path)

    const volume = {
      directory: dirname(yield* fs.realPath(root)),
      device: String((yield* fs.stat(root)).dev),
    }

    const result = yield* Effect.promise(() =>
      replayTrace(trace, join(root, 'replay.sqlite'), { arm, ...settings }),
    )

    yield* print({
      benchmark: 'write-sql',
      trace: trace.manifest.id,
      arm,
      block,
      position,
      settings,
      volume,
      engine: engine(),
      ...result,
    })
  }),
)

const summarize = Command.make(
  'summarize',
  { runs: Argument.FileText('runs') },
  Effect.fnUntraced(function* ({ runs }) {
    yield* print(summarizeRuns(runs))
  }),
)

const command = Command.make('write-sql').pipe(
  Command.withSubcommands([census, plan, replay, summarize]),
)

await Command.runWith(command, { version: '1' })(Bun.argv.slice(2)).pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.runPromise,
)
