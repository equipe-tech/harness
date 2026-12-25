import { Effect, Layer } from 'effect'
import { Socket } from 'effect/socket'

const openFailure = (kind: 'Unknown' | 'Timeout') =>
  new Socket.SocketError({
    reason: new Socket.SocketOpenError({ kind, cause: new Error('The connection did not open') }),
  })

const openedWebSocket = (connect: Effect.Effect<Socket.WebSocketLike>) =>
  Effect.gen(function* () {
    const { socket, settled } = yield* Effect.acquireRelease(
      Effect.map(connect, (created) => {
        const { promise, resolve } = Promise.withResolvers<void>()

        created.addEventListener('open', () => resolve(), { once: true })

        created.addEventListener('close', () => resolve(), { once: true })

        return { socket: created, settled: promise }
      }),
      ({ socket: created }) => Effect.sync(() => created.close(1000)),
    )

    yield* Effect.promise(() => settled).pipe(
      Effect.timeoutOrElse({
        duration: '10 seconds',
        orElse: () => Effect.fail(openFailure('Timeout')),
      }),
    )

    return socket.readyState === 1 ? socket : yield* openFailure('Unknown')
  })

export const openedSocketLayer = (url: string) =>
  Layer.effect(
    Socket.Socket,
    Socket.WebSocketConstructor.use((connect) =>
      Socket.fromWebSocket(openedWebSocket(Effect.sync(() => connect(url)))),
    ),
  )
