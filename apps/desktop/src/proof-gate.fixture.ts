import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Queue, Schema } from 'effect'

const answers = {
  Mismatch: { _tag: 'Success', value: 'another proof' },
  Outdated: {
    _tag: 'Failure',
    cause: [{ _tag: 'Die', defect: 'Unknown request tag: ProveEnvironment' }],
  },
  Unavailable: {
    _tag: 'Failure',
    cause: [{ _tag: 'Fail', error: { _tag: 'WorkspaceError', reason: 'Unavailable' } }],
  },
}

type Answer = 'Proven' | keyof typeof answers

type Peer = { upstream?: WebSocket; sent: Array<string>; closed: Deferred.Deferred<void> }

const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

export const proofGate = Effect.fnUntraced(function* (origin: string) {
  const dialed = yield* Queue.unbounded<{
    readonly sent: ReadonlyArray<string>
    readonly closed: Effect.Effect<void>
    readonly isClosed: () => boolean
    readonly answer: (answer: Answer) => Effect.Effect<void>
  }>()

  const peers: Array<Peer> = []
  const live = new URL(workspaceSocketPath, origin)

  live.protocol = 'ws:'

  const gate = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve<Peer>({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => {
          const peer: Peer = { sent: [], closed: Deferred.makeUnsafe<void>() }

          return server.upgrade(request, { data: peer }) ? undefined : new Response(null)
        },
        websocket: {
          open: (client) => {
            const upstream = new WebSocket(live, { headers: { origin } })
            const { closed, sent } = client.data
            let proven = false

            client.data.upstream = upstream

            peers.push(client.data)

            upstream.addEventListener('open', () => sent.forEach((frame) => upstream.send(frame)))

            upstream.addEventListener('message', (message) => {
              const data = String(message.data)

              if (proven) {
                client.send(data)

                return
              }

              proven = true

              Queue.offerUnsafe(dialed, {
                sent,
                closed: Deferred.await(closed),
                isClosed: () => Deferred.isDoneUnsafe(closed),
                answer: (answer) =>
                  Effect.sync(() => {
                    client.send(
                      answer === 'Proven'
                        ? data
                        : JSON.stringify({ ...readReply(data), exit: answers[answer] }),
                    )
                  }),
              })
            })
          },
          message: ({ data: { sent, upstream } }, frame) => {
            sent.push(String(frame))

            if (upstream?.readyState === WebSocket.OPEN) {
              upstream.send(frame)
            }
          },
          close: ({ data: { closed, upstream } }) => {
            upstream?.close()

            Deferred.doneUnsafe(closed, Effect.void)
          },
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )

  return {
    origin: gate.url.origin,
    next: Queue.take(dialed),
    dials: () => peers.length,
    sent: () => peers.flatMap(({ sent }) => sent),
  }
})
