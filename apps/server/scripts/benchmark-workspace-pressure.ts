import { BunServices, BunSocket } from '@effect/platform-bun'
import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Console, Effect, Equal, Layer, Stream } from 'effect'
import { Socket } from 'effect/socket'

import {
  workspaceSocketProtocol,
  WorkspaceWatch,
  workspaceWatches,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { access, setup } from '../src/attachments.fixture.ts'

const updates = 24
const clients = 10

const subscribe = (url: URL) => {
  const address = new URL(workspaceSocketPath, url)

  address.protocol = 'ws:'

  const protocol = workspaceSocketProtocol.pipe(
    Layer.provide(
      Socket.layerWebSocket(address.href, { headers: { Origin: url.origin } }).pipe(
        Layer.provide(BunSocket.layerWebSocketConstructor),
      ),
    ),
  )

  const watches = workspaceWatches(protocol, {
    token: () => access,
    lock: () => {
      throw new Error('Benchmark session refused')
    },
  })

  return Effect.gen(function* () {
    const pull = yield* Stream.toPull(yield* WorkspaceWatch)
    const [initial] = yield* pull

    if (initial.threads.length !== 3 || initial.reconnecting) {
      return yield* Effect.die('Unexpected initial workspace')
    }

    return pull
  }).pipe(Effect.provide(watches))
}

const benchmark = Effect.gen(function* () {
  const { id, rpc, url } = yield* setup()
  const connect = subscribe(url)
  const fast = yield* connect
  const paused = yield* Effect.forEach(Array.from({ length: clients - 1 }), () => connect)

  const rename = Effect.fnUntraced(function* (revision: number) {
    const title = `Revision ${revision}`

    yield* rpc.RenameThread({ id, title })

    const frames = yield* fast
    const [snapshot] = frames

    if (
      frames.length !== 1 ||
      snapshot.reconnecting ||
      snapshot.threads.find((row) => row.id === id)?.title !== title
    ) {
      return yield* Effect.die('Active client missed a rename')
    }

    return snapshot
  })

  for (let revision = 1; revision < updates; revision++) {
    yield* rename(revision)
  }

  const final = yield* rename(updates)

  const catchUp = Effect.fnUntraced(function* (pull: typeof fast) {
    let frames = 0

    while (frames < updates) {
      for (const snapshot of yield* pull) {
        frames++

        if (snapshot.reconnecting) {
          return yield* Effect.die('Paused client lost the connection')
        }

        if (Equal.equals(snapshot, final)) {
          return frames
        }
      }
    }

    return yield* Effect.die('Paused client did not converge')
  })

  const deliveries = yield* Effect.forEach(paused, catchUp, { concurrency: 'unbounded' })

  yield* Console.log(JSON.stringify({ clients, updates, deliveries }))
})

await benchmark.pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.timeout('60 seconds'),
  Effect.runPromise,
)
