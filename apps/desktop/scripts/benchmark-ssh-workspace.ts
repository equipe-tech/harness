import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Console, Effect, FileSystem, Stream } from 'effect'

import { sampleSummary } from '../../server/scripts/agent-loop-turn-metrics.ts'
import { id } from '../../server/src/environment-node.fixture.ts'
import {
  WorkspaceClient,
  WorkspaceWatch,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { manageNodes } from '../src/node-management.ts'
import { sshNode, sshServerAt } from '../src/ssh-server.fixture.ts'
import { withSshWorkspace } from '../src/ssh-workspace.ts'

const sample = (start: number) =>
  Effect.gen(function* () {
    const verified = performance.now()
    const client = yield* WorkspaceClient
    const pull = yield* (yield* WorkspaceWatch).pipe(Stream.rechunk(1), Stream.toPull)
    const [initial] = yield* pull
    const live = performance.now()

    if (initial.threads[0]?.id !== id) {
      return yield* Effect.die('Unexpected workspace')
    }

    const reads = yield* Effect.forEach(Array.from({ length: 10 }), () =>
      Effect.gen(function* () {
        const before = performance.now()
        const detail = yield* client.GetThread({ id })

        if (detail.id !== id) {
          return yield* Effect.die('Unexpected thread')
        }

        return performance.now() - before
      }),
    )

    return { setup: verified - start, subscription: live - verified, reads }
  })

const benchmark = Effect.gen(function* () {
  const { credentials, database, server } = yield* sshNode('SSH benchmark')
  const { route } = yield* sshServerAt(database)
  const config = join(dirname(credentials), 'route')

  yield* (yield* FileSystem.FileSystem).writeFileString(config, JSON.stringify(route), {
    mode: 0o600,
  })

  const registry = manageNodes(join(dirname(credentials), 'registry'))
  const entered = performance.now()

  yield* registry.add(server.environmentId, config)

  const enrollmentMs = performance.now() - entered
  const pairs = []

  const file = Effect.suspend(() =>
    withSshWorkspace(config, credentials, sample(performance.now())),
  )

  const saved = Effect.suspend(() =>
    registry.connect(server.environmentId, sample(performance.now())),
  )

  for (let index = 0; index < 10; index++) {
    const pair =
      index % 2 === 0
        ? { file: yield* file, saved: yield* saved }
        : { saved: yield* saved, file: yield* file }

    pairs.push(pair)
  }

  const summary = (rounds: ReadonlyArray<Effect.Success<typeof saved>>) => ({
    setupMs: sampleSummary(rounds.map((round) => round.setup)),
    firstWorkspaceMs: sampleSummary(rounds.map((round) => round.subscription)),
    warmGetThreadMs: sampleSummary(rounds.flatMap((round) => round.reads)),
  })

  yield* Console.log(
    JSON.stringify({
      enrollmentMs,
      file: summary(pairs.map((pair) => pair.file)),
      registered: summary(pairs.map((pair) => pair.saved)),
    }),
  )
})

await Effect.runPromise(
  benchmark.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('1 minute')),
)
