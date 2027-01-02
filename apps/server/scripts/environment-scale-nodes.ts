import { dirname, join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { serverStateFile } from '@harness/contracts/server-state'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import {
  ConfigProvider,
  Console,
  Context,
  Effect,
  FileSystem,
  Layer,
  Schedule,
  Schema,
  Stdio,
  Stream,
} from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { delayedSocket } from '../../desktop/src/delayed-socket.fixture.ts'
import { nodeRegistry } from '../../desktop/src/node-registry.ts'
import { pairSshWorkspace, sshDestination } from '../../desktop/src/ssh-pairing.ts'
import { loopbackPort, sshServer } from '../../desktop/src/ssh-server.fixture.ts'
import { startPublishedNode } from '../src/environment-node.fixture.ts'
import { previewProjectFolders } from '../src/preview-project-folders.ts'
import { lastText, serve } from '../src/scenario.test-utils.ts'
import { ThreadExecution } from '../src/thread-execution.ts'
import { localWorkspace } from '../src/workspace.ts'

const Options = Schema.Struct({
  home: Schema.String,
  environments: Schema.Natural,
  threads: Schema.Natural,
  rttMs: Schema.Natural,
  ssh: Schema.Boolean,
})

type Options = typeof Options.Type

const epoch = () => performance.timeOrigin + performance.now()

const seed = Effect.fnUntraced(function* (database: string, threads: number) {
  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  for (let index = 0; index < threads; index++) {
    yield* catalog.create({
      startId: ThreadId.make(`thread-${index}`),
      cwd: dirname(database),
      systemPrompt: 'Fixture',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    })
  }
}, Effect.scoped)

const reply = (text: string) => {
  const [, count = '1', every = '0'] = text.split(' ')
  let answer = ''

  return Stream.range(0, Number(count) - 1).pipe(
    Stream.rechunk(1),
    Stream.schedule(Schedule.spaced(Number(every))),
    Stream.map((index) => {
      const delta = `${index}@${epoch().toFixed(2)} `

      answer += delta

      return { _tag: 'TextDelta' as const, text: delta }
    }),
    Stream.concat(Stream.suspend(() => Stream.make(assistantText(answer), responseEnded()))),
  )
}

const startNode = Effect.fnUntraced(function* (
  database: string,
  route: string,
  { home, rttMs }: Options,
) {
  const fs = yield* FileSystem.FileSystem

  const provider = scriptedProvider(
    Array.from({ length: 1000 }, () => (request) => reply(lastText(request))),
  )

  const execution = yield* serve(database, provider, home)

  const { id, state } = yield* startPublishedNode(
    database,
    crypto.getRandomValues(new Uint8Array(32)),
    {
      workspace: localWorkspace(database, execution.authority),
      folders: previewProjectFolders,
      execution: Layer.succeed(ThreadExecution, execution),
    },
  )

  if (rttMs > 0) {
    const socket = yield* delayedSocket(state.socket, rttMs)

    yield* fs.writeFileString(serverStateFile(database), JSON.stringify({ ...state, socket }))
  }

  const credentials = join(dirname(database), 'pairing')

  const settings = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ HARNESS_DATABASE: database }),
  )

  yield* pairSshWorkspace(credentials).pipe(Effect.provide(settings))

  const nodes = join(home, '.harness', 'nodes')

  yield* nodeRegistry(nodes).add(yield* sshDestination(route, credentials))

  return id
})

const copyNode = Effect.fnUntraced(function* (template: string, route: string, options: Options) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'scale-' })
  const database = join(yield* fs.realPath(directory), 'threads.sqlite')

  yield* fs.copyFile(template, database)

  const workers = yield* Layer.build(residentDatabaseWorkers(database))

  return yield* startNode(database, route, options).pipe(Effect.provideContext(workers))
})

const loopback = Effect.fnUntraced(function* (directory: string) {
  const knownHosts = join(directory, 'known_hosts')

  yield* (yield* FileSystem.FileSystem).writeFileString(knownHosts, '', { mode: 0o600 })

  return {
    host: '127.0.0.1',
    port: loopbackPort(),
    user: 'client',
    knownHosts,
    identityFile: join(directory, 'key'),
  }
})

const stalls = Effect.fnUntraced(function* () {
  let worst = 0
  let at = performance.now()

  const timer = setInterval(() => {
    const now = performance.now()

    worst = Math.max(worst, now - at - 20)

    at = now
  }, 20)

  yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(timer)))

  return () => {
    const stall = worst

    worst = 0

    return stall
  }
})

const host = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const io = yield* Stdio.Stdio

  const options = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Options))(
    (yield* io.args)[0],
  )

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'scale-' }),
  )

  const template = join(options.home, 'threads.sqlite')
  const route = join(directory, 'route')

  yield* seed(template, options.threads)

  const ssh = options.ssh ? (yield* sshServer).route : yield* loopback(directory)

  yield* fs.writeFileString(route, JSON.stringify(ssh), { mode: 0o600 })

  const ids = yield* Effect.forEach(Array.from({ length: options.environments }), () =>
    copyNode(template, route, options),
  )

  const stalled = yield* stalls()

  yield* Console.log(JSON.stringify(ids))

  yield* io.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(() => Console.log(JSON.stringify(stalled()))),
  )
})

BunRuntime.runMain(host.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
