import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import { readSavedHistory, ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Console, Context, Effect, FileSystem, Layer, Redacted, Stream } from 'effect'

import { ThreadWatch, WorkspaceClient } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { localProjectFolders } from '../src/project-folders.ts'
import { serveWorkspace } from '../src/server.ts'
import { ThreadExecution, threadExecutionLayer } from '../src/thread-execution.ts'
import { localWorkspace } from '../src/workspace.ts'
import { benchmarkTools } from './agent-loop-tools.ts'
import { sampleSummary } from './agent-loop-turn-metrics.ts'
import {
  benchmarkModel,
  makeScriptedModel,
  settlementNotes,
  settlementNotesPath,
  turnPrompt,
} from './agent-loop-workload.ts'
import { benchmarkClient } from './benchmark-workspace-client.ts'

const delays = [0, 20, 100, 200]
const rounds = 8
const calls = 8
const prompt = turnPrompt(1)
const inputId = InputId.make('read-notes')

const startNode = Effect.fnUntraced(function* (database: string, cwd: string, home: string) {
  yield* Layer.build(ThreadStore.sqlite(database))

  const storage = yield* serverDatabase(database)

  if (!storage) {
    return yield* Effect.die('Missing database workers')
  }

  const { catalog, threads, loop } = yield* benchmarkTools(database, 'code-mode')
  const model = makeScriptedModel(calls, { request: () => undefined, failed: () => false })
  const authority = yield* makeThreadAuthority

  const runtime = yield* Layer.build(
    threadExecutionLayer(
      database,
      authority,
      () => model.layer,
      catalog,
      home,
      undefined,
      loop,
    ).pipe(Layer.provide(BunServices.layer)),
  )

  const token = Redacted.make(crypto.randomUUID())

  const { url } = yield* serveWorkspace({
    port: 0,
    token,
    workspace: localWorkspace(database, authority, catalog),
    folders: localProjectFolders([benchmarkModel], undefined, home).pipe(
      Layer.provide([catalog, BunServices.layer]),
    ),
    execution: Layer.succeedContext(runtime),
  })

  return {
    client: benchmarkClient(url, token),
    working: Context.get(runtime, ThreadExecution).working,
    history: readSavedHistory(storage.reader),
    model,
    create: (index: number) =>
      threads.create({
        startId: ThreadId.make(`latency-${String(index).padStart(4, '0')}`),
        cwd,
        systemPrompt: 'Fixture system prompt.',
        model: benchmarkModel.id,
        thinking: 'low',
        speed: 'standard',
      }),
  }
})

type Node = Effect.Success<ReturnType<typeof startNode>>

const observeRun = Effect.fnUntraced(function* (working: Node['working']) {
  const pull = yield* Stream.toPull(working.pipe(Stream.rechunk(1)))
  const [busy] = yield* pull

  if (busy) {
    return yield* Effect.die('Expected an idle server')
  }

  return Effect.gen(function* () {
    const [active] = yield* pull
    const start = performance.now()
    const [remaining] = yield* pull
    const end = performance.now()

    if (!active || remaining) {
      return yield* Effect.die('Expected one counted run')
    }

    return end - start
  })
})

const observeClient = Effect.fnUntraced(function* (id: ThreadId, transit: Effect.Effect<void>) {
  const watch = yield* ThreadWatch

  const pull = yield* watch(id).pipe(
    Stream.mapEffect((detail) => Effect.as(transit, detail), { concurrency: 'unbounded' }),
    Stream.rechunk(1),
    Stream.toPull,
  )

  const [initial] = yield* pull

  if (initial.status !== 'Idle' || initial.sequence !== 0) {
    return yield* Effect.die('Expected an empty thread')
  }

  return Effect.gen(function* () {
    let first: number | undefined

    while (true) {
      const [detail] = yield* pull
      const now = performance.now()

      if (detail.retrying || detail.failure || detail.id !== id) {
        return yield* Effect.die('Unexpected thread or interrupted run')
      }

      if (detail.sequence > 0) {
        first ??= now
      }

      if (detail.status === 'Done' && first !== undefined) {
        return { first, done: now, sequence: detail.sequence }
      }
    }
  })
})

const checkHistory = (events: ReadonlyArray<ThreadEvent>, sequence: number) => {
  const end = events.at(-1)
  const cells = events.filter((event) => event._tag === 'CellEnded' && event.status === 'Completed')

  const reads = events.filter(
    (event) => event._tag === 'ToolCallStarted' && event.nested?.name === 'read',
  )

  if (
    end?._tag !== 'RunEnded' ||
    end.failure ||
    end.sequence !== sequence ||
    cells.length !== calls ||
    reads.length !== calls
  ) {
    throw new Error('Incomplete Code Mode history or stale final projection')
  }
}

const measure = Effect.fnUntraced(function* (node: Node, index: number, rttMs: number) {
  const id = yield* node.create(index)
  const rpc = yield* WorkspaceClient
  const transit = rttMs === 0 ? Effect.void : Effect.sleep(rttMs / 2)
  const snapshots = yield* observeClient(id, transit)
  const run = yield* observeRun(node.working)
  const turn = node.model.start(1)

  const submit = Effect.gen(function* () {
    yield* transit

    const receipt = yield* rpc.SubmitThreadInput({ id, inputId, text: prompt })

    yield* transit

    if (receipt !== inputId) {
      return yield* Effect.die('Wrong receipt')
    }

    return performance.now()
  })

  const start = performance.now()

  const { receipt, view, nodeMs } = yield* Effect.all(
    { receipt: submit, view: snapshots, nodeMs: run },
    { concurrency: 'unbounded' },
  )

  if (turn.requests !== calls + 1 || turn.failures.length !== 0) {
    return yield* Effect.die(
      new Error(`Unexpected model requests: ${turn.requests}, ${turn.failures.join(', ')}`),
    )
  }

  checkHistory(yield* node.history(id), view.sequence)

  return {
    rttMs,
    firstUpdateMs: view.first - start,
    receiptMs: receipt - start,
    nodeMs,
    doneMs: view.done - start,
  }
}, Effect.scoped)

const compare = Effect.fnUntraced(function* (node: Node) {
  const samples = []
  let index = 0

  for (let round = 0; round <= rounds; round++) {
    const offset = round % delays.length

    for (const rttMs of [...delays.slice(offset), ...delays.slice(0, offset)]) {
      const sample = yield* measure(node, index++, rttMs)

      if (round > 0) {
        samples.push(sample)
      }
    }
  }

  for (const rttMs of delays) {
    const group = samples.filter((sample) => sample.rttMs === rttMs)

    yield* Console.log(
      JSON.stringify({
        benchmark: 'node-latency',
        bun: Bun.version,
        platform: `${process.platform}-${process.arch}`,
        calls,
        rttMs,
        firstUpdateMs: sampleSummary(group.map((sample) => sample.firstUpdateMs)),
        receiptMs: sampleSummary(group.map((sample) => sample.receiptMs)),
        nodeMs: sampleSummary(group.map((sample) => sample.nodeMs)),
        doneMs: sampleSummary(group.map((sample) => sample.doneMs)),
      }),
    )
  }
})

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-node-' }),
  )

  const database = join(directory, 'threads.sqlite')
  const cwd = join(directory, 'project')
  const home = join(directory, 'home')

  yield* fs.makeDirectory(home)

  yield* fs.makeDirectory(join(cwd, 'docs'), { recursive: true })

  yield* fs.writeFileString(join(cwd, settlementNotesPath), settlementNotes)

  yield* Effect.gen(function* () {
    const node = yield* startNode(database, cwd, home)

    yield* compare(node).pipe(Effect.provide(node.client))
  }).pipe(Effect.scoped, Effect.provide(residentDatabaseWorkers(database)))
})

await benchmark.pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.timeout('3 minutes'),
  Effect.runPromise,
)
