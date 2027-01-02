import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { GitHubSegment } from '@harness/contracts/github-repositories'
import { EnvironmentId, InputId, ThreadId } from '@harness/contracts/ids'
import { serviceAvailability } from '@harness/server/service-availability'
import { ByteSize, Console, Effect, Schema, Stream } from 'effect'

import { nodeLinger } from '../src/node-availability.ts'
import { discoverNode } from '../src/node-discovery.ts'
import { prepareNode } from '../src/node-install.ts'
import { manageNodes } from '../src/node-management.ts'
import { nodeStatus, watchNode } from '../src/node-monitor.ts'
import { ProjectDraft } from '../src/node-project-thread.ts'
import { nodeProjects } from '../src/node-projects.ts'
import { sshRoute } from '../src/ssh-pairing.ts'

const path = Schema.NonEmptyString
const update = Schema.Literals(['refresh', 'renew'])

const projectCommand = Schema.Union([
  Schema.Tuple([Schema.Literal('projects'), EnvironmentId]),
  Schema.Tuple([Schema.Literal('prepare-project'), EnvironmentId, GitHubSegment, GitHubSegment]),
  Schema.Tuple([Schema.Literal('project-intent')]),
  Schema.Tuple([Schema.Literal('start-project'), InputId]),
  Schema.Tuple([Schema.Literal('project-status'), InputId, ThreadId]),
])

const request = Schema.Union([
  projectCommand,
  Schema.Tuple([Schema.Literal('list')]),
  Schema.Tuple([Schema.Literal('probe'), path]),
  Schema.Tuple([Schema.Literal('install'), path, path, Schema.Literal('--start-service')]),
  Schema.Tuple([Schema.Literal('add'), EnvironmentId, path]),
  Schema.Tuple([update, EnvironmentId]),
  Schema.Tuple([update, EnvironmentId, path]),
  Schema.Tuple([Schema.Literals(['connect', 'status', 'remove']), EnvironmentId]),
])

const directory = join(homedir(), '.harness', 'nodes')
const nodes = manageNodes(directory)
const projects = nodeProjects(directory)
const invalidDraft = () => ({ reason: 'InvalidProjectDraft' })

const draft = Stream.fromReadableStream({
  evaluate: () => Bun.stdin.stream(),
  onError: invalidDraft,
}).pipe(
  Stream.limitBytes(ByteSize.bytes(96 * 1024), () => Stream.fail(invalidDraft())),
  Stream.decodeText(),
  Stream.mkString,
  Effect.flatMap(
    Schema.decodeUnknownEffect(Schema.fromJsonString(ProjectDraft), { onExcessProperty: 'error' }),
  ),
  Effect.mapError(invalidDraft),
)

const executeProject = Effect.fnUntraced(function* (args: typeof projectCommand.Type) {
  switch (args[0]) {
    case 'projects':
      return yield* projects.list(args[1])
    case 'prepare-project':
      return yield* projects.prepare(args[1], args[2], args[3])
    case 'project-intent':
      return { inputId: (yield* projects.intent(yield* draft)).inputId }
    case 'start-project':
      return yield* projects.start({ inputId: args[1], draft: yield* draft })
    case 'project-status':
      return yield* projects.status({ inputId: args[1], draft: yield* draft }, args[2])
  }
})

const status = Effect.fnUntraced(function* (id: EnvironmentId) {
  const { server, linger } = yield* Effect.all(
    { server: nodes.connect(id, nodeStatus), linger: nodes.linger(id) },
    { concurrency: 2 },
  )

  return { ...server, ...serviceAvailability(server, linger) }
})

const install = Effect.fnUntraced(function* (
  route: Parameters<typeof prepareNode>[0],
  manifest: string,
) {
  const result = yield* prepareNode(route, manifest)

  const service = result.installed
    ? ({ mode: 'Service', startup: 'Enabled' } as const)
    : ({ mode: 'Unknown', startup: 'Unknown' } as const)

  return { ...result, ...serviceAvailability(service, yield* nodeLinger(route)) }
})

const execute = Effect.fnUntraced(function* (args: typeof request.Type) {
  switch (args[0]) {
    case 'list':
      return yield* nodes.list
    case 'probe':
      return (yield* discoverNode(yield* sshRoute(args[1]))).environment
    case 'install':
      return yield* install(yield* sshRoute(args[1]), args[2])
    case 'add':
      return yield* nodes.add(args[1], args[2])
    case 'refresh':
    case 'renew':
      return yield* nodes.update(args[1], args[0], args[2])
    case 'status':
      return yield* status(args[1])
    case 'connect':
      return yield* nodes.connect(args[1], watchNode)
    case 'remove':
      yield* nodes.remove(args[1])

      return { removed: args[1] }
    default:
      return yield* executeProject(args)
  }
})

const usage = `Usage: manage-nodes.ts list | probe ROUTE | install ROUTE MANIFEST --start-service
  add ID ROUTE | refresh ID [ROUTE] | renew ID [ROUTE] | status ID | connect ID | remove ID
  projects ID | prepare-project ID OWNER NAME
  project-intent < DRAFT | start-project INPUT_ID < DRAFT | project-status INPUT_ID THREAD_ID < DRAFT
  DRAFT: JSON from prepare-project plus model, thinking, speed and text`

BunRuntime.runMain(
  Schema.decodeUnknownEffect(request)(process.argv.slice(2)).pipe(
    Effect.mapError(() => ({ reason: usage })),
    Effect.flatMap(execute),
    Effect.flatMap((result) => Console.log(JSON.stringify(result))),
    Effect.provide(BunServices.layer),
    Effect.tapError(({ reason }) => Console.error(reason)),
  ),
  { disableErrorReporting: true },
)
