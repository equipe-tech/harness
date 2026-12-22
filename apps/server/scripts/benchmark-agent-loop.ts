import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { makeProjectPrompt } from '@harness/thread-runtime/project-prompt'
import type { RunObserver } from '@harness/thread-runtime/run-observation'
import { Cause, Console, Effect, Exit, FileSystem, Layer } from 'effect'
import { Statement } from 'effect/sql'

import { makeThreadEnvironment } from '../src/thread-environment.ts'
import { localWorkspace } from '../src/workspace.ts'
import { makeCallTimeline } from './agent-loop-call-metrics.ts'
import type { CallCheckpoint } from './agent-loop-call-metrics.ts'
import { concurrentThreads, measureThreads } from './agent-loop-concurrency.ts'
import type { Group } from './agent-loop-concurrency.ts'
import {
  adoptSnapshot,
  databaseBytes,
  emptyThreadState,
  eventTriggers,
  saveSnapshot,
} from './agent-loop-database.ts'
import type { SavedThreadState } from './agent-loop-database.ts'
import { runTurn, withCellWorker } from './agent-loop-runtime.ts'
import type { CellWorkerVariant, TurnServices } from './agent-loop-runtime.ts'
import { openTabs } from './agent-loop-tabs.ts'
import { benchmarkTools } from './agent-loop-tools.ts'
import type { ToolVariant } from './agent-loop-tools.ts'
import {
  agentMemory,
  firstTurn,
  makeTurnTimeline,
  makeTurnWindow,
  summarizeWindow,
} from './agent-loop-turn-metrics.ts'
import {
  benchmarkModel,
  execResult,
  makeScriptedModel,
  settlementNotes,
  settlementNotesPath,
  turnPrompt,
} from './agent-loop-workload.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'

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
const concurrency = flags.has('--threads') ? positive('--threads') : undefined

if (Bun.isStandaloneExecutable && cellWorker === 'bundled') {
  throw new Error('The standalone benchmark uses embedded workers. Omit --cell-worker.')
}

const turns = positive(
  '--turns',
  concurrency === undefined && resume === undefined ? 6400 : undefined,
)

const callsPerRun = positive('--calls-per-run', 1)
const windowSize = positive('--window', 20)
const tabCount = flags.has('--tabs') ? positive('--tabs') : undefined
const snapshotDirectory = flags.get('--snapshot-dir')

if (
  concurrency !== undefined &&
  (callsPerRun !== 1 ||
    tabCount !== undefined ||
    flags.has('--checkpoints') ||
    flags.has('--call-checkpoints') ||
    flags.has('--window'))
) {
  throw new Error(
    '--threads measures all warm turns with one call each, no tabs and no checkpoints',
  )
}

const defaultCheckpoints = [100, 200, 400, 800, 1600, 3200, 6400]
const defaultCallCheckpoints = [50, 100, 200, 400, 800, 1600, 3200]

const checkpoints = new Set([
  ...(flags.get('--checkpoints')?.split(',').map(Number) ??
    (resume === undefined ? defaultCheckpoints : [])),
  turns,
])

const callCheckpoints = new Set(
  callsPerRun === 1
    ? []
    : [
        ...(flags.get('--call-checkpoints')?.split(',').map(Number) ?? defaultCallCheckpoints),
        callsPerRun,
      ].filter((call) => call <= callsPerRun),
)

const threadId = ThreadId.make('0b3f7c1e-5a2d-4e8f-9c61-7d2a4b6e8f10')

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(['git', ...args], { cwd: import.meta.dir })
    .stdout.toString()
    .trim()

const identity = {
  benchmark: 'agent-loop',
  variant,
  cell_worker: Bun.isStandaloneExecutable ? 'embedded' : cellWorker,
  calls_per_run: callsPerRun,
  ...(concurrency !== undefined && { threads: concurrency }),
  commit: Bun.isStandaloneExecutable ? null : git('rev-parse', '--short', 'HEAD') || null,
  dirty: Bun.isStandaloneExecutable
    ? null
    : git('status', '--porcelain', '--untracked-files=no') !== '',
}

const snapshotName = (turn: number) =>
  callsPerRun === 1
    ? `agent-loop-${variant}-${turn}.sqlite`
    : `agent-loop-${variant}-${turn}-calls-${callsPerRun}.sqlite`

const emit = <A extends object>(line: A) => Console.log(JSON.stringify({ ...identity, ...line }))

let currentTurn = 0

let currentRequest = 0

const failedRequest = () =>
  callsPerRun === 1 ? '' : `, model request ${currentRequest} of ${callsPerRun + 1}`

type TurnTimeline = ReturnType<typeof makeTurnTimeline>

type ScriptedModel = ReturnType<typeof makeScriptedModel>

type CallTimeline = ReturnType<typeof makeCallTimeline>

type Instruments = {
  readonly id: ThreadId
  readonly prompt: (turn: number) => string
  readonly timeline: TurnTimeline
  readonly calls: CallTimeline | undefined
  readonly model: ScriptedModel
  readonly observe: RunObserver['Service']
}

type ThreadTotals = () => { readonly events: number; readonly compactions: number }

const agentStatements = makeHistoryStatementCounter()

let requestDigest: ScriptedModel['digest'] = () => ({ digested_requests: 0, request_digest: '' })

const reportCall = (database: string, totals: ThreadTotals) => (line: CallCheckpoint) => {
  Bun.gc(true)

  const memory = agentMemory()
  const { events, compactions } = totals()

  Effect.runSync(
    emit({
      phase: 'call_checkpoint',
      turns: currentTurn,
      ...line,
      events: events + line.run_events,
      compactions,
      ...memory,
      ...databaseBytes(database),
      ...requestDigest(),
    }),
  )
}

const makeInstruments = (database: string, totals: ThreadTotals): Instruments => {
  const timeline = makeTurnTimeline()

  const calls =
    callsPerRun === 1
      ? undefined
      : makeCallTimeline({
          calls: callsPerRun,
          codeMode: variant === 'code-mode',
          window: windowSize,
          checkpoints: callCheckpoints,
          report: reportCall(database, totals),
        })

  const model = makeScriptedModel(callsPerRun, {
    request: (request) => {
      currentRequest = request

      timeline.mark(`request_${request}`)

      calls?.request(request)
    },
    failed: () => timeline.failed() || calls?.failed() === true,
  })

  requestDigest = model.digest

  const observe: RunObserver['Service'] =
    calls === undefined
      ? timeline.observe
      : (output) => {
          timeline.observe(output)

          calls.observe(output)
        }

  return { id: threadId, timeline, calls, model, observe, prompt: turnPrompt }
}

const measureTurn = (services: TurnServices, instruments: Instruments, turn: number) =>
  Effect.gen(function* () {
    const { timeline, calls, model } = instruments

    timeline.start()

    const modelTurn = model.start(turn)

    calls?.start(modelTurn)

    const cpu = process.cpuUsage()
    const started = performance.now()

    timeline.mark('submit')

    yield* runTurn(services, instruments.id, instruments.prompt(turn), () =>
      timeline.mark('runtime_ready'),
    )

    timeline.mark('returned')

    const wallMs = performance.now() - started
    const used = process.cpuUsage(cpu)

    const { record, problems } = timeline.finish(
      modelTurn,
      { wallMs, cpuMs: (used.user + used.system) / 1000 },
      { codeMode: variant === 'code-mode', calls: callsPerRun },
    )

    problems.push(...(calls?.problems() ?? []))

    if (modelTurn.toolResult !== execResult) {
      problems.push(`tool result differs: ${JSON.stringify(modelTurn.toolResult)}`)
    }

    if (problems.length > 0) {
      return yield* Effect.die(new Error(`${instruments.id} turn ${turn}: ${problems.join('\n')}`))
    }

    return record
  })

const checkpoint = (
  database: string,
  { first, recent }: ReturnType<ReturnType<typeof makeTurnWindow>['snapshot']>,
  progress: { readonly turn: number; readonly index: number; readonly events: number },
  compactions: number,
  tabs: Effect.Success<ReturnType<typeof openTabs>> | undefined,
) =>
  Effect.gen(function* () {
    if (tabs) {
      yield* tabs.settle(progress.events)
    }

    const later = recent.filter((record) => resume === undefined || record !== first)

    Bun.gc(true)

    const memory = agentMemory()
    const files = databaseBytes(database)

    const snapshot = snapshotDirectory
      ? yield* saveSnapshot(database, snapshotDirectory, snapshotName(progress.turn))
      : null

    yield* emit({
      phase: 'checkpoint',
      turns: progress.turn,
      run_turns: progress.index,
      ...summarizeWindow(later.length === 0 ? recent : later),
      resume_first_turn: resume !== undefined && first ? firstTurn(first) : null,
      compactions,
      events: progress.events,
      ...memory,
      ...files,
      ...requestDigest(),
      agent_statements: agentStatements.snapshot(),
      ...tabs?.snapshot(),
      snapshot,
    })
  })

const turnServices = (
  database: string,
  home: string,
  providers: (cwd: string) => ScriptedModel['layer'],
  observe: RunObserver['Service'],
) =>
  Effect.gen(function* () {
    const { threads, loop } = yield* benchmarkTools(database, variant)

    const services: TurnServices = {
      database,
      home,
      environment: yield* makeThreadEnvironment(database, providers, observe, loop),
    }

    return { threads, services }
  })

const watchedTabs = (database: string) =>
  tabCount === undefined ? Effect.undefined : openTabs(database, threadId, tabCount)

const createThread = (
  threads: Effect.Success<ReturnType<typeof benchmarkTools>>['threads'],
  project: string,
) =>
  Effect.gen(function* () {
    const projectPrompt = yield* makeProjectPrompt

    yield* threads.create({
      startId: threadId,
      cwd: project,
      systemPrompt: yield* projectPrompt(project, ''),
      model: benchmarkModel.id,
      thinking: 'low',
      speed: 'standard',
    })
  })

const benchmark = (
  database: string,
  project: string,
  home: string,
  saved: SavedThreadState,
  group: Group | undefined,
) =>
  Effect.gen(function* () {
    yield* Layer.build(ThreadStore.sqlite(database))

    let events = saved.events

    const instruments = makeInstruments(database, () => ({
      events,
      compactions: saved.compactions + instruments.timeline.compactions(),
    }))

    const { providers, observe } = group ?? {
      providers: () => instruments.model.layer,
      observe: instruments.observe,
    }

    const { threads, services } = yield* turnServices(database, home, providers, observe)

    if (saved.turns === 0) {
      yield* createThread(threads, project)
    }

    yield* emit({
      phase: 'start',
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      resumed_from: resume ?? null,
      saved_turns: saved.turns,
      saved_threads: saved.threads,
      saved_events: saved.events,
      event_triggers: eventTriggers(database),
    })

    if (group) {
      const measurements = yield* measureThreads(database, group, saved, turns, (actor, turn) =>
        measureTurn(services, actor, turn),
      )

      const snapshot = snapshotDirectory
        ? yield* saveSnapshot(
            database,
            snapshotDirectory,
            `agent-loop-${variant}-${saved.turns + 1 + turns}-threads-${group.actors.length}.sqlite`,
          )
        : null

      for (const line of measurements) {
        yield* emit({ ...line, ...(line.phase === 'warm' && { snapshot }) })
      }

      return
    }

    const window = makeTurnWindow(windowSize)

    const tabs = yield* watchedTabs(database)

    for (let index = 1; index <= turns; index += 1) {
      const turn = saved.turns + index

      currentTurn = turn

      currentRequest = 0

      const record = yield* measureTurn(services, instruments, turn)

      events += record.events

      window.add(record)

      if (checkpoints.has(index)) {
        const compactions = saved.compactions + instruments.timeline.compactions()

        yield* checkpoint(database, window.snapshot(), { turn, index, events }, compactions, tabs)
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

  const group =
    concurrency === undefined ? undefined : yield* concurrentThreads(project, threadId, concurrency)

  const saved =
    resume === undefined
      ? emptyThreadState
      : yield* adoptSnapshot(resume, database, group?.actors ?? [{ id: threadId, cwd: project }])

  yield* benchmark(database, project, home, saved, group).pipe(
    Effect.provideService(Statement.CurrentTransformer, agentStatements.transformer),
    Effect.provide(localWorkspace(database)),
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
  const where =
    concurrency === undefined
      ? `at turn ${currentTurn}${failedRequest()}`
      : 'during concurrent execution'

  await Effect.runPromise(
    Console.error(`Agent loop benchmark failed ${where}:\n${Cause.pretty(exit.cause)}`),
  )

  process.exit(1)
}

process.exit(0)
