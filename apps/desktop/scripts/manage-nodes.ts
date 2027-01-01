import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { EnvironmentId } from '@harness/contracts/ids'
import { Console, Effect, Schema } from 'effect'

import { discoverNode } from '../src/node-discovery.ts'
import { prepareNode } from '../src/node-install.ts'
import { manageNodes } from '../src/node-management.ts'
import { nodeStatus, watchNode } from '../src/node-monitor.ts'
import { sshRoute } from '../src/ssh-pairing.ts'

const path = Schema.NonEmptyString
const update = Schema.Literals(['refresh', 'renew'])

const request = Schema.Union([
  Schema.Tuple([Schema.Literal('list')]),
  Schema.Tuple([Schema.Literal('probe'), path]),
  Schema.Tuple([Schema.Literal('install'), path, path, Schema.Literal('--start-service')]),
  Schema.Tuple([Schema.Literal('add'), EnvironmentId, path]),
  Schema.Tuple([update, EnvironmentId]),
  Schema.Tuple([update, EnvironmentId, path]),
  Schema.Tuple([Schema.Literals(['connect', 'status', 'remove']), EnvironmentId]),
])

const nodes = manageNodes(join(homedir(), '.harness', 'nodes'))

const execute = Effect.fnUntraced(function* (args: typeof request.Type) {
  switch (args[0]) {
    case 'list':
      return yield* nodes.list
    case 'probe':
      return (yield* discoverNode(yield* sshRoute(args[1]))).environment
    case 'install':
      return yield* prepareNode(yield* sshRoute(args[1]), args[2])
    case 'add':
      return yield* nodes.add(args[1], args[2])
    case 'refresh':
    case 'renew':
      return yield* nodes.update(args[1], args[0], args[2])
    case 'status':
      return yield* nodes.connect(args[1], nodeStatus)
    case 'connect':
      return yield* nodes.connect(args[1], watchNode)
    case 'remove':
      yield* nodes.remove(args[1])

      return { removed: args[1] }
  }
})

const usage = `Usage: manage-nodes.ts list | probe ROUTE | install ROUTE MANIFEST --start-service
  add ID ROUTE | refresh ID [ROUTE] | renew ID [ROUTE] | status ID | connect ID | remove ID`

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
