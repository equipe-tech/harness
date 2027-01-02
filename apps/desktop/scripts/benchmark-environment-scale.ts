import { BunServices } from '@effect/platform-bun'
import type { EnvironmentId } from '@harness/contracts/ids'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Console, Context, Deferred, Effect, FileSystem, Layer, Stream } from 'effect'

import { sampleSummary } from '../../server/scripts/agent-loop-turn-metrics.ts'
import { upload } from '../../server/src/attachments.fixture.ts'
import {
  ThreadWatch,
  WorkspaceClient,
  WorkspaceWatch,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import {
  connectLocal,
  ssh,
  startNodes,
  startSidecar,
  tunnels,
  usage,
} from './environment-scale-processes.ts'
import type { Scenario } from './environment-scale-processes.ts'

const typical: Scenario = { environments: 3, threads: 500, producers: 5, rttMs: 0 }

const scenarios: ReadonlyArray<Scenario> = [
  { ...typical, environments: 1 },
  typical,
  { ...typical, environments: 5 },
  { ...typical, environments: 10 },
  { ...typical, threads: 50 },
  { ...typical, threads: 2000 },
  { ...typical, producers: 1 },
  { ...typical, producers: 20 },
  { ...typical, rttMs: 50 },
  { ...typical, rttMs: 150 },
  { ...typical, rttMs: 300 },
  { environments: 10, threads: 2000, producers: 20, rttMs: 150 },
]

const deltas = 150
const everyMs = 20
const opens = 20
const bursts = 10
const uploads = 4
const outages = 3
const idle = ThreadId.make('thread-0')
const expected = Array.from({ length: deltas }, (_, index) => index).join()
const image = { ...upload, bytes: new Uint8Array(5 * 1024 * 1024) }

image.bytes.set(upload.bytes)

const epoch = () => performance.timeOrigin + performance.now()

const timed = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = performance.now()

    yield* call

    return performance.now() - start
  })

const probe = <E, R>(call: Effect.Effect<unknown, E, R>, pauseMs: number, times: Array<number>) =>
  timed(call).pipe(
    Effect.tap((ms) => Effect.sync(() => times.push(ms))),
    Effect.andThen(Effect.sleep(pauseMs)),
  )

const openEnvironment = Effect.fnUntraced(function* (
  nodes: Effect.Success<ReturnType<typeof startSidecar>>['nodes'],
  id: EnvironmentId,
) {
  const services = yield* Layer.build(
    WorkspaceClient.layer.pipe(Layer.provideMerge(nodes.connection(id))),
  )

  return {
    id,
    rpc: Context.get(services, WorkspaceClient),
    thread: Context.get(services, ThreadWatch),
    workspace: Context.get(services, WorkspaceWatch),
    listed: yield* Deferred.make<number>(),
    live: false,
  }
})

type Environment = Effect.Success<ReturnType<typeof openEnvironment>>

const connectEnvironment = Effect.fnUntraced(function* (
  environment: Environment,
  connect: Effect.Effect<void>,
  threads: number,
) {
  const start = performance.now()

  yield* environment.workspace.pipe(
    Stream.runForEach((next) =>
      Effect.gen(function* () {
        if (next.threads.length !== threads) {
          return yield* Effect.die('Wrong environment projection')
        }

        environment.live = !next.reconnecting

        if (environment.live) {
          yield* Deferred.succeed(environment.listed, performance.now() - start)
        }
      }),
    ),
    Effect.forkScoped,
  )

  return { online: yield* timed(connect), listed: yield* Deferred.await(environment.listed) }
})

const savedAnswer = ({ timeline }: ThreadDetail) => {
  const answer = timeline.findLast(
    (entry) => entry._tag === 'Message' && entry.role === 'Assistant',
  )

  return answer?._tag === 'Message'
    ? Array.from(answer.text.matchAll(/(\d+)@/gu), ([, index]) => index).join()
    : undefined
}

const produce = Effect.fnUntraced(function* (environment: Environment, index: number) {
  const id = ThreadId.make(`thread-${index + 1}`)
  const inputId = InputId.make(crypto.randomUUID())
  const pull = yield* environment.thread(id).pipe(Stream.rechunk(1), Stream.toPull)
  const [{ sequence }] = yield* pull
  const lag: Array<number> = []

  const submit = environment.rpc
    .SubmitThreadInput({ id, inputId, text: `stream ${deltas} ${everyMs}` })
    .pipe(
      Effect.flatMap((saved) => (saved === inputId ? Effect.void : Effect.die('Wrong receipt'))),
    )

  const follow = Effect.gen(function* () {
    let shown: string | undefined

    while (true) {
      const [detail] = yield* pull
      const { streaming = shown } = detail

      if (streaming !== shown) {
        shown = streaming

        lag.push(epoch() - Number(streaming?.match(/@([\d.]+) $/u)?.[1]))
      }

      if (detail.status === 'Done' && detail.sequence > sequence) {
        return savedAnswer(detail)
      }
    }
  })

  const { receiptMs, answer } = yield* Effect.all(
    { receiptMs: timed(submit), answer: follow },
    { concurrency: 'unbounded' },
  )

  if (answer !== expected) {
    return yield* Effect.die('The saved answer lost, repeated or reordered a delta')
  }

  return { receiptMs, lag }
}, Effect.scoped)

const untilLive = (environment: Environment, live: boolean) =>
  Effect.sleep('5 millis').pipe(Effect.repeat({ until: () => environment.live === live }))

const recover = Effect.fnUntraced(function* (
  environments: ReadonlyArray<Environment>,
  pid: number,
) {
  const children = yield* tunnels(pid)

  if (children.length !== environments.length) {
    return yield* Effect.die(`Expected ${environments.length} tunnels, found ${children.length}`)
  }

  children.forEach((child) => process.kill(child, 'SIGKILL'))

  const recoveredMs = yield* Effect.forEach(
    environments,
    (environment) =>
      timed(Effect.andThen(untilLive(environment, false), untilLive(environment, true))),
    { concurrency: 'unbounded' },
  )

  return { recoveredMs, rssMb: (yield* usage(pid)).rssMb }
})

const compare = Effect.fnUntraced(function* (home: string, scenario: Scenario) {
  const host = yield* startNodes(home, scenario)
  const { nodes, link, pid, pipe } = yield* startSidecar(home)
  const local = yield* connectLocal(link)
  const environments = yield* Effect.forEach(host.ids, (id) => openEnvironment(nodes, id))
  const first = environments[0]
  const other = environments.at(-1)

  if (!first || !other) {
    return yield* Effect.die('Missing environments')
  }

  const connected = yield* Effect.forEach(
    environments,
    (environment) =>
      connectEnvironment(
        environment,
        Effect.promise(() => nodes.connect(environment.id)),
        scenario.threads,
      ),
    { concurrency: 'unbounded' },
  )

  const readLocal = { call: local.rpc.GetThread({ id: idle }), pauseMs: 15 }
  const openB = Stream.runHead(other.thread(idle))

  const remote = {
    readB: { call: other.rpc.GetThread({ id: idle }), pauseMs: 15 },
    openB: { call: openB, pauseMs: 200 },
  }

  const window = Effect.fnUntraced(function* <A, E, R>(
    load: Effect.Effect<A, E, R>,
    reads: Partial<typeof remote> = remote,
  ) {
    const probes = Object.entries({ readLocal, ...reads }).map(([name, { call, pauseMs }]) => {
      const times: Array<number> = []

      return { name, times, run: Effect.forever(probe(call, pauseMs, times)) }
    })

    const before = yield* usage(pid)
    const sent = { ...pipe }

    yield* host.stall

    const began = performance.now()
    const result = yield* Effect.raceAllFirst([load, ...probes.map(({ run }) => run)])
    const seconds = (performance.now() - began) / 1000
    const after = yield* usage(pid)

    return {
      ...result,
      ...Object.fromEntries(probes.map(({ name, times }) => [name, sampleSummary(times)])),
      sidecar: {
        cpuPercent: Math.round(((after.cpuSeconds - before.cpuSeconds) / seconds) * 100),
        rssMb: after.rssMb,
        frames: pipe.frames - sent.frames,
        kilobytes: Math.round((pipe.bytes - sent.bytes) / 1024),
      },
      nodeStallMs: Math.round(yield* host.stall),
    }
  })

  const opening = Effect.fnUntraced(function* <E, R>(
    rounds: number,
    round: (times: Array<number>) => Effect.Effect<unknown, E, R>,
  ) {
    const times: Array<number> = []

    yield* Effect.sleep('1 second')

    const before = yield* usage(pid)

    yield* Effect.replicateEffect(round(times), rounds)

    const after = yield* usage(pid)

    return {
      ...sampleSummary(times),
      cpuMs: Math.round((after.cpuSeconds - before.cpuSeconds) * 1000),
      rssMb: after.rssMb,
    }
  })

  const busy = environments.length > 1 ? environments.slice(0, -1) : environments

  const stream = Effect.gen(function* () {
    const producers = Array.from({ length: scenario.producers }, (_, index) =>
      produce(busy[index % busy.length] ?? first, Math.floor(index / busy.length)),
    )

    const [b, ...a] = yield* Effect.all([produce(other, scenario.producers), ...producers], {
      concurrency: 'unbounded',
    })

    return {
      receiptB: b.receiptMs,
      streamB: sampleSummary(b.lag),
      receiptA: sampleSummary(a.map(({ receiptMs }) => receiptMs)),
      streamA: sampleSummary(a.flatMap(({ lag }) => lag)),
    }
  })

  const upstream = Effect.replicateEffect(timed(first.rpc.UploadAttachment(image)), uploads)

  yield* window(Effect.sleep('1 second'))

  const spaced = yield* opening(opens, (times) => probe(openB, 200, times))
  const rapid = yield* opening(opens, (times) => probe(openB, 0, times))

  const reversed = yield* opening(opens, (times) =>
    Effect.andThen(Effect.timeoutOption(openB, '20 millis'), probe(openB, 200, times)),
  )

  const burst = yield* opening(bursts, (times) =>
    Effect.all(
      Array.from({ length: 3 }, () => probe(openB, 500, times)),
      { concurrency: 'unbounded' },
    ),
  )

  const quiet = yield* window(Effect.sleep('3 seconds'))
  const streaming = yield* window(stream)

  const uploading = yield* window(
    Effect.map(Effect.all([stream, upstream], { concurrency: 'unbounded' }), ([result, times]) => ({
      ...result,
      uploadMs: sampleSummary(times),
    })),
  )

  const recovering = yield* window(
    Effect.map(Effect.replicateEffect(recover(environments, pid), outages), (rounds) => ({
      recoveryMs: sampleSummary(rounds.flatMap(({ recoveredMs }) => recoveredMs)),
      rssMb: rounds.map(({ rssMb }) => rssMb),
    })),
    {},
  )

  yield* Console.log(
    JSON.stringify({
      benchmark: 'environment-scale',
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      transport: ssh ? 'OpenSSH' : 'forward',
      ...scenario,
      onlineMs: sampleSummary(connected.map(({ online }) => online)),
      firstListMs: sampleSummary(connected.map(({ listed }) => listed)),
      largestFrameKb: Math.round(pipe.largest / 1024),
      opening: { spaced, rapid, reversed, burst },
      quiet,
      streaming,
      uploading,
      recovering,
    }),
  )
}, Effect.scoped)

const benchmark = (scenario: Scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'scale-home-' })

    yield* compare(yield* fs.realPath(home), scenario)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('3 minutes'),
    Effect.runPromise,
  )

const only = Bun.argv.flatMap((flag) => (flag.startsWith('--only=') ? [Number(flag.slice(7))] : []))

for (const [index, scenario] of scenarios.entries()) {
  if (only.length === 0 || only.includes(index)) {
    await benchmark(scenario)
  }
}
