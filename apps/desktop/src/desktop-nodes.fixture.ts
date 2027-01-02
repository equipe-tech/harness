import { dirname, join } from 'node:path'

import type {
  DesktopNodeEvent,
  DesktopNodeRequest,
  DesktopNodeState,
} from '@harness/contracts/desktop-nodes'
import type { EnvironmentId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, FileSystem, Layer, Queue, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { desktopNodes } from '../../web/src/workspace/services/DesktopConnection.ts'
import {
  ThreadWatch,
  WorkspaceClient,
  WorkspaceWatch,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { nodeRequest, readNodeEvent } from './node-pipe.ts'
import { nodeRegistry } from './node-registry.ts'
import { nodeSession } from './node-session.ts'
import { sshDestination } from './ssh-pairing.ts'
import { capture, loopbackPort, sshNode, sshServer } from './ssh-server.fixture.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

export const register = Effect.fnUntraced(function* (
  name: string,
  directory: string,
  beforeReply?: Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem
  const node = yield* sshNode(name, beforeReply)
  const home = dirname(node.credentials)
  const config = join(home, 'config')

  const route = real
    ? (yield* sshServer).route
    : {
        host: '127.0.0.1',
        port: loopbackPort(),
        user: 'client',
        knownHosts: join(home, 'known_hosts'),
        identityFile: join(home, 'key'),
      }

  if (!real) {
    yield* fs.writeFileString(route.knownHosts, '', { mode: 0o600 })
  }

  yield* fs.writeFileString(config, JSON.stringify(route), { mode: 0o600 })

  const stored = yield* sshDestination(config, node.credentials)

  yield* nodeRegistry(directory).add(stored)

  return { ...node, id: node.server.environmentId, stored }
})

export const bridge = Effect.fnUntraced(function* (
  directory: string,
  databases?: ReadonlyMap<number, string>,
  beforeWrite: (event: DesktopNodeEvent) => Effect.Effect<void> = () => Effect.void,
) {
  const document = crypto.randomUUID()
  const requests = yield* Queue.unbounded<DesktopNodeRequest | null>()
  const closed = yield* Deferred.make<void>()
  const received = yield* Deferred.make<DesktopNodeEvent>()
  const obsolete = yield* Deferred.make<DesktopNodeEvent>()
  const probe = crypto.randomUUID()
  const { observe, tunnels } = capture(databases)
  let hold = false
  let listener: ((event: DesktopNodeEvent) => void) | undefined
  const frames: Array<string> = []
  const events: Array<DesktopNodeEvent> = []
  const sent: Array<DesktopNodeRequest> = []
  const states: Array<DesktopNodeState> = []
  const reconnected = yield* Deferred.make<void>()
  const dispatched = yield* Deferred.make<void>()

  const accept = yield* nodeSession(directory, (line) =>
    Effect.gen(function* () {
      const event = readNodeEvent(line, document)

      if (!event || readNodeEvent(line, crypto.randomUUID())) {
        throw new Error('Wrong document')
      }

      yield* beforeWrite(event)

      frames.push(line)

      events.push(event)

      if ('key' in event && event.key === probe) {
        Deferred.doneUnsafe(obsolete, Effect.succeed(event))
      }

      if (hold && event._tag === 'Reply') {
        hold = false

        Deferred.doneUnsafe(received, Effect.succeed(event))
      } else {
        listener?.(event)
      }
    }).pipe(Effect.uninterruptible),
  )

  yield* Stream.fromQueue(requests).pipe(
    Stream.runForEach((request) =>
      accept(nodeRequest(document, request)).pipe(
        Effect.andThen(request === null ? Deferred.succeed(closed, undefined) : Effect.void),
      ),
    ),
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, observe),
    Effect.forkScoped,
  )

  const send = (request: DesktopNodeRequest) => {
    sent.push(request)

    Queue.offerUnsafe(requests, request)

    if (request._tag === 'Cancel') {
      Deferred.doneUnsafe(dispatched, Effect.void)
    }
  }

  const nodes = desktopNodes({
    send,
    subscribe: (receive) => {
      listener = receive

      return () => {
        listener = undefined
      }
    },
  })

  if (!nodes) {
    return yield* Effect.die('Missing bridge')
  }

  nodes.subscribe((event) => {
    if (
      event.state === 'Online' &&
      states.some((prior) => prior.id === event.id && prior.state === 'Reconnecting')
    ) {
      Deferred.doneUnsafe(reconnected, Effect.void)
    }

    states.push(event)
  })

  const open = (id: EnvironmentId) =>
    Effect.gen(function* () {
      const services = yield* Layer.build(
        WorkspaceClient.layer.pipe(Layer.provideMerge(nodes.connection(id))),
      )

      return {
        rpc: Context.get(services, WorkspaceClient),
        workspace: Context.get(services, WorkspaceWatch),
        detail: Context.get(services, ThreadWatch),
        connect: Effect.promise(() => nodes.connect(id)),
      }
    })

  return {
    nodes,
    open,
    states,
    tunnels,
    frames,
    events,
    sent,
    reconnected: Deferred.await(reconnected),
    hold: () => {
      hold = true
    },
    held: Deferred.await(received),
    deliver: (event: DesktopNodeEvent) => listener?.(event),
    wake: (verify: boolean) => send({ _tag: 'Wake', verify }),
    replayControls: (id: EnvironmentId) => {
      for (const tag of ['Connect', 'Disconnect'] as const) {
        const event = sent.find((request) => request._tag === tag && request.id === id)

        if (!event) {
          throw new Error('Missing connection request')
        }

        send(event)
      }
    },
    replay: (request: DesktopNodeRequest) =>
      Effect.sync(() => {
        if (request._tag === 'Command') {
          send({ ...request, key: probe })
        }
      }).pipe(Effect.andThen(Deferred.await(obsolete))),
    close: Queue.offer(requests, null).pipe(Effect.andThen(Deferred.await(closed))),
    cancelled: Deferred.await(dispatched),
  }
})
