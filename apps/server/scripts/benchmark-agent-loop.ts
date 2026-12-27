import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { makeProjectPrompt } from '@harness/thread-runtime/project-prompt'
import type { RunObserver } from '@harness/thread-runtime/run-observation'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Cause, Console, Effect, Exit, FileSystem, Layer } from 'effect'
import { Statement } from 'effect/sql'

import { makeThreadEnvironment } from '../src/thread-environment.ts'
import { residentThread } from '../src/thread-lookup.ts'
import { localWorkspace } from '../src/workspace.ts'
import { makeCallTimeline } from './agent-loop-call-metrics.ts'
import type { CallCheckpoint } from './agent-loop-call-metrics.ts'
import { concurrentThreads, measureThreads } from './agent-loop-concurrency.ts'
import type { Group } from './agent-loop-concurrency.ts'
import { makeAppendCounter } from './agent-loop-counter.ts'
import {
  adoptSnapshot,
  agentLoopWorkers,
  databaseBytes,
  emptyThreadState,
  eventTriggers,
  saveSnapshot,
} from './agent-loop-database.ts'
import type { SavedThreadState } from './agent-loop-database.ts'
import { makeBenchmarkOutput } from './agent-loop-identity.ts'
import {
  callCheckpoints,
  callsPerRun,
  cellWorker,
  checkpoints,
  coldResume,
  concurrency,
  resume,
  snapshotDirectory,
  tabCount,
  turns,
  variant,
  windowSize,
} from './agent-loop-options.ts'
import { runTurn, withCellWorker } from './agent-loop-runtime.ts'
import type { TurnServices } from './agent-loop-runtime.ts'
import { openTabs } from './agent-loop-tabs.ts'
import { benchmarkTools } from './agent-loop-tools.ts'
import { agentMemory, makeTurnTimeline, makeTurnWindow } from './agent-loop-turn-metrics.ts'
import {
  benchmarkModel,
  execResult,
  makeScriptedModel,
  settlementNotes,
  settlementNotesPath,
  turnPrompt,
} from './agent-loop-workload.ts'
import { makeHistoryStatementCounter } from './history-statement-counter.ts'

const threadId = ThreadId.make('0b3f7c1e-5a2d-4e8f-9c61-7d2a4b6e8f10')

const appends = makeAppendCounter()

const emit = makeBenchmarkOutput({
  variant,
  cell_worker: Bun.isStandaloneExecutable ? 'embedded' : cellWorker,
  calls_per_run: callsPerRun,
  ...(concurrency !== undefined && { threads: concurrency }),
})

const snapshotName = (turn: number) =>
  callsPerRun === 1
    ? `agent-loop-${variant}-${turn}.sqlite`
    : `agent-loop-${variant}-${turn}-calls-${callsPerRun}.sqlite`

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
const historyReads = appends.measureReads()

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

      calls?.request(request, model.digestBodies)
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

    yield* runTurn(services, instruments.id, instruments.prompt(turn), timeline.mark)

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
  window: ReturnType<typeof makeTurnWindow>,
  progress: { readonly turn: number; readonly index: number; readonly events: number },
  compactions: number,
  tabs: Effect.Success<ReturnType<typeof openTabs>> | undefined,
) =>
  Effect.gen(function* () {
    if (tabs) {
      yield* tabs.settle()
    }

    const digest = requestDigest()

    Bun.gc(true)

    const memory = agentMemory()
    const files = databaseBytes(database)

    const snapshot = snapshotDirectory
      ? yield* saveSnapshot(database, snapshotDirectory, snapshotName(progress.turn))
      : null

    yield* emit({
      phase: coldResume ? 'cold_resume' : 'checkpoint',
      turns: progress.turn,
      run_turns: progress.index,
      ...window.snapshot(resume !== undefined),
      compactions,
      events: progress.events,
      ...memory,
      ...files,
      ...digest,
      agent_statements: agentStatements.snapshot(),
      admission_statements: agentStatements.admissionSnapshot(),
      ...historyReads(),
      ...tabs?.snapshot(),
      snapshot,
    })
  })

const turnServices = (
  database: string,
  authority: ThreadAuthority,
  home: string,
  providers: (cwd: string) => ScriptedModel['layer'],
  observe: RunObserver['Service'],
) =>
  Effect.gen(function* () {
    const { threads, loop, catalog } = yield* benchmarkTools(database, variant)

    const services: TurnServices = {
      database,
      authority,
      home,
      stored: residentThread(threads),
      environment: yield* makeThreadEnvironment(
        database,
        providers,
        observe,
        { settled: () => undefined, changed: () => undefined, verify: () => Effect.void },
        home,
        loop,
        catalog,
      ),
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
  authority: ThreadAuthority,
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

    const { threads, services } = yield* turnServices(database, authority, home, providers, observe)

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
      const measurements = yield* measureThreads(
        database,
        group,
        saved,
        turns,
        appends,
        (actor, turn) => measureTurn(services, actor, turn),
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

      const finishAppends = appends.begin()
      const record = yield* measureTurn(services, instruments, turn)

      events += record.events

      window.add(record, finishAppends(record.events))

      if (checkpoints.has(index)) {
        const compactions = saved.compactions + instruments.timeline.compactions()

        yield* checkpoint(database, window, { turn, index, events }, compactions, tabs)
      }
    }
  })

export const runBenchmark = Effect.fnUntraced(function* <E>(
  capture:
    | {
        readonly worker: typeof Worker
        readonly finish: Effect.Effect<void, E, FileSystem.FileSystem>
      }
    | undefined,
) {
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
      : yield* adoptSnapshot(
          resume,
          database,
          group?.actors ?? [{ id: threadId, cwd: project }],
          coldResume,
        )

  const authority = yield* makeThreadAuthority

  yield* benchmark(database, authority, project, home, saved, group).pipe(
    Effect.provideService(Statement.CurrentTransformer, agentStatements.transformer),
    Effect.provide(localWorkspace(database, authority)),
    Effect.provide(agentLoopWorkers(database, appends, undefined, capture?.worker)),
    withCellWorker(cellWorker, join(root, 'bundle')),
    Effect.scoped,
  )

  if (capture) {
    yield* capture.finish
  }
}, Effect.scoped)

if (import.meta.main) {
  const exit = await runBenchmark(undefined).pipe(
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
}
