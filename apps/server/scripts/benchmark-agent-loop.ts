import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { projectPrompt } from '@harness/thread-runtime/project-prompt'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Cause, Console, Context, Effect, Exit, FileSystem, Layer } from 'effect'

import { makeRenameBranch } from '../src/rename-branch.ts'
import { makeThreadEnvironment } from '../src/thread-environment.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from '../src/worktree-reclaim.ts'
import {
  adoptSnapshot,
  databaseBytes,
  emptyThreadState,
  saveSnapshot,
} from './agent-loop-database.ts'
import type { SavedThreadState } from './agent-loop-database.ts'
import { runTurn, toolLoop, withCellWorker } from './agent-loop-runtime.ts'
import type { CellWorkerVariant, ToolVariant, TurnServices } from './agent-loop-runtime.ts'
import { firstTurn, makeTurnTimeline, summarizeWindow } from './agent-loop-turn-metrics.ts'
import type { TurnRecord } from './agent-loop-turn-metrics.ts'
import {
  benchmarkModel,
  execResult,
  makeScriptedModel,
  settlementNotes,
  settlementNotesPath,
  turnPrompt,
} from './agent-loop-workload.ts'

const flags = new Map(
  Bun.argv.flatMap((value, index) =>
    value.startsWith('--') ? [[value, Bun.argv[index + 1]] as const] : [],
  ),
)

const positive = (name: string, fallback?: number) => {
  const text = flags.get(name)
  const value = text === undefined ? fallback : Number(text)

  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} needs a positive integer`)
  }

  return value
}

const choice = <A extends string>(name: string, options: readonly [A, ...ReadonlyArray<A>]) => {
  const text = flags.get(name) ?? options[0]
  const value = options.find((option) => option === text)

  if (value === undefined) {
    throw new Error(`${name} must be one of ${options.join(', ')}`)
  }

  return value
}

const variant = choice<ToolVariant>('--tool', ['code-mode', 'simulated'])
const cellWorker = choice<CellWorkerVariant>('--cell-worker', ['source', 'bundled'])
const resume = flags.get('--resume')
const turns = positive('--turns', resume === undefined ? 6400 : undefined)
const windowSize = positive('--window', 20)
const snapshotDirectory = flags.get('--snapshot-dir')
const defaultCheckpoints = [100, 200, 400, 800, 1600, 3200, 6400]

const checkpoints = new Set([
  ...(flags.get('--checkpoints')?.split(',').map(Number) ??
    (resume === undefined ? defaultCheckpoints : [])),
  turns,
])

const threadId = ThreadId.make('0b3f7c1e-5a2d-4e8f-9c61-7d2a4b6e8f10')

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(['git', ...args], { cwd: import.meta.dir })
    .stdout.toString()
    .trim()

const identity = {
  benchmark: 'agent-loop',
  variant,
  cell_worker: cellWorker,
  commit: git('rev-parse', '--short', 'HEAD') || null,
  dirty: git('status', '--porcelain', '--untracked-files=no') !== '',
}

const megabytes = (bytes: number) => Math.round((bytes / 1_048_576) * 10) / 10

const emit = <A extends object>(line: A) => Console.log(JSON.stringify({ ...identity, ...line }))

let currentTurn = 0

type TurnTimeline = ReturnType<typeof makeTurnTimeline>

type ScriptedModel = ReturnType<typeof makeScriptedModel>

const measureTurn = (
  services: TurnServices,
  timeline: TurnTimeline,
  model: ScriptedModel,
  turn: number,
) =>
  Effect.gen(function* () {
    currentTurn = turn

    timeline.start()

    const modelTurn = model.start(turn)
    const cpu = process.cpuUsage()
    const started = performance.now()

    timeline.mark('submit')

    yield* runTurn(services, threadId, turnPrompt(turn), () => timeline.mark('runtime_ready'))

    timeline.mark('returned')

    const wallMs = performance.now() - started
    const used = process.cpuUsage(cpu)

    const { record, problems } = timeline.finish(
      modelTurn,
      { wallMs, cpuMs: (used.user + used.system) / 1000 },
      variant === 'code-mode',
    )

    if (modelTurn.toolResult !== execResult) {
      problems.push(`tool result differs: ${JSON.stringify(modelTurn.toolResult)}`)
    }

    if (problems.length > 0) {
      return yield* Effect.die(new Error(problems.join('\n')))
    }

    return record
  })

const checkpoint = (
  database: string,
  records: ReadonlyArray<TurnRecord>,
  progress: { readonly turn: number; readonly index: number; readonly events: number },
  compactions: number,
) =>
  Effect.gen(function* () {
    const [first, ...later] = records
    const recent = (resume === undefined || later.length === 0 ? records : later).slice(-windowSize)

    Bun.gc(true)

    const memory = process.memoryUsage()
    const files = yield* databaseBytes(database)

    const snapshot = snapshotDirectory
      ? yield* saveSnapshot(
          database,
          snapshotDirectory,
          `agent-loop-${variant}-${progress.turn}.sqlite`,
        )
      : null

    yield* emit({
      phase: 'checkpoint',
      turns: progress.turn,
      run_turns: progress.index,
      ...summarizeWindow(recent),
      resume_first_turn: resume !== undefined && first ? firstTurn(first) : null,
      compactions,
      events: progress.events,
      heap_used_mb: megabytes(memory.heapUsed),
      rss_mb: megabytes(memory.rss),
      ...files,
      snapshot,
    })
  })

const turnServices = (
  database: string,
  home: string,
  timeline: TurnTimeline,
  model: ScriptedModel,
) =>
  Effect.gen(function* () {
    const catalog = yield* Layer.build(threadCatalogLayer(database))
    const threads = Context.get(catalog, ThreadCatalog)

    const reclaim = yield* Layer.build(
      worktreeReclaimLayer().pipe(
        Layer.provide([Layer.succeedContext(catalog), BunServices.layer]),
      ),
    )

    const renameBranch = makeRenameBranch(threads, Context.get(reclaim, WorktreeReclaim))
    const loop = yield* toolLoop(variant, database, [benchmarkModel], renameBranch, execResult)

    const services: TurnServices = {
      database,
      home,
      environment: yield* makeThreadEnvironment(
        database,
        () => model.layer,
        timeline.observe,
        loop,
      ),
    }

    return { threads, services }
  })

const benchmark = (database: string, project: string, home: string, saved: SavedThreadState) =>
  Effect.gen(function* () {
    yield* Layer.build(ThreadStore.sqlite(database))

    const timeline = makeTurnTimeline()
    const model = makeScriptedModel(timeline.mark)
    const { threads, services } = yield* turnServices(database, home, timeline, model)

    if (saved.turns === 0) {
      yield* threads.create({
        startId: threadId,
        cwd: project,
        systemPrompt: yield* projectPrompt(project, ''),
        model: benchmarkModel.id,
        thinking: 'low',
        speed: 'standard',
      })
    }

    yield* emit({
      phase: 'start',
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      resumed_from: resume ?? null,
      saved_turns: saved.turns,
      saved_events: saved.events,
      event_triggers: saved.triggers,
    })

    const records: Array<TurnRecord> = []
    let events = saved.events

    for (let index = 1; index <= turns; index += 1) {
      const turn = saved.turns + index
      const record = yield* measureTurn(services, timeline, model, turn)

      events += record.events

      records.push(record)

      if (checkpoints.has(index)) {
        const compactions = saved.compactions + timeline.compactions()

        yield* checkpoint(database, records, { turn, index, events }, compactions)
      }
    }
  })

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-agent-loop-' })
  const root = yield* fs.realPath(temporary)
  const state = join(root, 'state')
  const project = join(root, 'project')
  const home = join(root, 'home')
  const database = join(state, 'threads.sqlite')

  yield* Effect.forEach([state, join(project, 'docs'), home], (directory) =>
    fs.makeDirectory(directory, { recursive: true }),
  )

  yield* fs.writeFileString(join(project, settlementNotesPath), settlementNotes)

  const saved =
    resume === undefined
      ? emptyThreadState
      : yield* adoptSnapshot(resume, database, threadId, project)

  yield* benchmark(database, project, home, saved).pipe(
    Effect.provide(threadDatabaseWorkers(database)),
    withCellWorker(cellWorker, join(root, 'bundle')),
    Effect.scoped,
  )
})

const exit = await program.pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.runPromiseExit,
)

if (Exit.isFailure(exit)) {
  await Effect.runPromise(
    Console.error(
      `Agent loop benchmark failed at turn ${currentTurn}:\n${Cause.pretty(exit.cause)}`,
    ),
  )

  process.exit(1)
}

process.exit(0)
