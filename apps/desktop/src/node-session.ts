import type {
  DesktopNodeEvent,
  DesktopNodeRequest,
  DesktopNodeState,
} from '@harness/contracts/desktop-nodes'
import type { EnvironmentId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Fiber, FiberMap, FiberSet, RcMap, Semaphore, Stream } from 'effect'

import { WorkspaceTransport } from '../../web/src/workspace/services/EnvironmentConnection.ts'
import { WorkspaceLive } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { wakeSignal } from './connection-supervisor.ts'
import { manageNodes } from './node-management.ts'
import { nodeEvent, readNodeRequest } from './node-pipe.ts'
import { prepareProject } from './node-projects.ts'
import { nodeCommand, nodeWatch } from './node-rpc.ts'
import type { SshWorkspace } from './ssh-workspace.ts'

type Emit = (event: DesktopNodeEvent) => Effect.Effect<void>

type Operation = Extract<DesktopNodeRequest, { readonly generation: string }>

type Route = (request: Operation) => Effect.Effect<void>

type Registration = {
  readonly attempt: number
  revisions: ReadonlyArray<string>
  readonly wake: Effect.Success<typeof wakeSignal>['wake']
}

const failure = (request: Operation, reason: string): DesktopNodeEvent => {
  const { key, id, generation } = request

  return { _tag: 'Failed', key, id, generation, reason }
}

const revalidate = new Set([
  'Pairing',
  'HostKey',
  'Authentication',
  'Unauthorized',
  'EnvironmentMismatch',
  'Untrusted',
  'Corrupt',
  'Unsafe',
])

const terminal = (reason: string) =>
  revalidate.has(reason) ? 'Revalidate' : reason === 'ServerOutdated' ? 'Unavailable' : 'Offline'

const openRoute = Effect.fnUntraced(function* (id: EnvironmentId, generation: string, send: Emit) {
  const context = yield* Effect.context<SshWorkspace>()
  const transport = yield* WorkspaceTransport
  const { standby } = yield* WorkspaceLive
  const openThread = yield* standby
  const calls = yield* FiberMap.make<string>()
  const cancellations = yield* FiberSet.make()
  const credits = new Map<string, Deferred.Deferred<void>>()
  const interrupted = yield* Deferred.make<never, WorkspaceError>()

  const handle = (
    request: Operation,
  ): Effect.Effect<void, { readonly reason: string }, SshWorkspace> => {
    const { key } = request
    const target = { id, generation, key }

    switch (request._tag) {
      case 'Prepare': {
        let cloning = false

        return prepareProject({ owner: request.owner, name: request.name }, () => {
          cloning = true
        }).pipe(
          Effect.mapError((error) =>
            cloning && error.reason === 'Unavailable' ? { reason: 'CloneUnconfirmed' } : error,
          ),
          Effect.flatMap((project) => send({ _tag: 'Prepared', ...target, project })),
        )
      }
      case 'Command':
        return nodeCommand(request.rpc).pipe(
          Effect.flatMap((body) => send({ _tag: 'Reply', ...target, body })),
        )
      case 'Watch':
        return nodeWatch(request.rpc, openThread).pipe(
          Stream.runForEach((value) =>
            Effect.gen(function* () {
              const credit = yield* Deferred.make<void>()

              credits.set(key, credit)

              yield* send({ _tag: 'Frame', ...target, value })

              yield* Deferred.await(credit)
            }),
          ),
          Effect.andThen(send({ _tag: 'End', ...target })),
          Effect.ensuring(Effect.sync(() => credits.delete(key))),
        )
      default:
        return Effect.void
    }
  }

  const route: Route = (request) => {
    const { key } = request

    if (request.generation !== generation) {
      return send(failure(request, 'Unavailable'))
    }

    if (request._tag === 'Cancel') {
      return Effect.asVoid(FiberSet.run(cancellations, FiberMap.remove(calls, key)))
    }

    if (request._tag === 'Ack') {
      const credit = credits.get(key)

      return credit ? Effect.asVoid(Deferred.succeed(credit, undefined)) : Effect.void
    }

    const run = handle(request).pipe(
      Effect.provideContext(context),
      Effect.catchDefect(() => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))),
      Effect.catch(({ reason }) => {
        const reply = send(failure(request, reason))

        return reason === 'Unavailable'
          ? transport.confirm.pipe(
              Effect.matchEffect({
                onSuccess: () => reply,
                onFailure: (error) => Deferred.fail(interrupted, error),
              }),
            )
          : reply
      }),
    )

    return Effect.asVoid(FiberMap.run(calls, key, run, { onlyIfMissing: true }))
  }

  return { route, lost: Deferred.await(interrupted) }
})

const desktopSession = Effect.fnUntraced(function* (directory: string, send: Emit) {
  const nodes = manageNodes(directory)
  const sessions = yield* FiberMap.make<EnvironmentId>()
  const controls = yield* FiberSet.make()
  const listings = yield* FiberSet.make()
  const turns = yield* RcMap.make({ lookup: (_id: EnvironmentId) => Semaphore.make(1) })
  const online = new Map<EnvironmentId, Route>()
  const active = new Map<EnvironmentId, Registration>()
  let latest = 0

  const change = <A, R>(id: EnvironmentId, operation: Effect.Effect<A, never, R>) =>
    RcMap.get(turns, id).pipe(
      Effect.flatMap((turn) => turn.withPermit(operation)),
      Effect.scoped,
      FiberSet.run(controls),
    )

  const connect = Effect.fnUntraced(function* (id: EnvironmentId, attempt: number) {
    const { wakes, wake } = yield* wakeSignal
    const registration: Registration = { attempt, revisions: [], wake }
    let verified = false
    let shown = ''

    const state = (
      state: DesktopNodeState['state'],
      reason?: string,
      generation: string = crypto.randomUUID(),
    ) =>
      Effect.suspend(() => {
        const status = `${state}:${reason}`

        if (shown === status) {
          return Effect.void
        }

        shown = status

        verified ||= state === 'Online'

        return send({
          _tag: 'State',
          id,
          attempt,
          state,
          generation,
          ...(reason && { reason }),
        })
      })

    const searching = Effect.suspend(() => state(verified ? 'Reconnecting' : 'Connecting'))

    const ready = Effect.gen(function* () {
      const generation = crypto.randomUUID()
      const { route, lost } = yield* openRoute(id, generation, send)

      yield* Effect.addFinalizer(() => Effect.sync(() => online.delete(id)))

      online.set(id, route)

      yield* state('Online', undefined, generation)

      return yield* lost
    })

    active.set(id, registration)

    return yield* searching.pipe(
      Effect.andThen(
        nodes.hold(id, {
          wakes,
          claim: (...revisions) => {
            registration.revisions = revisions
          },
          online: ready,
          retrying: ({ reason }) =>
            verified || reason === 'Conflict' ? searching : state('Offline', reason),
          exhausted: ({ reason }) => state('Offline', reason),
          resuming: searching,
        }),
      ),
      Effect.catch(({ reason }) => state(terminal(reason), reason)),
      Effect.catchDefect(() => state('Unavailable')),
      Effect.ensuring(Effect.sync(() => active.delete(id))),
    )
  })

  const disconnect = (id: EnvironmentId, attempt: number, reason?: string) =>
    change(
      id,
      Effect.gen(function* () {
        if (active.get(id)?.attempt !== attempt) {
          return
        }

        online.delete(id)

        yield* FiberMap.remove(sessions, id)

        if (reason) {
          yield* send({
            _tag: 'State',
            id,
            attempt,
            generation: crypto.randomUUID(),
            state: 'Offline',
            reason,
          })
        }
      }),
    )

  const list = (key: string, requested: number) =>
    nodes
      .registrations((records) => {
        const revisions = new Map(
          records.map(({ environment, revision }) => [environment.id, revision]),
        )

        const retired = Array.from(active).flatMap(([id, { attempt, revisions: held }]) => {
          const current = revisions.get(id)
          const outdated = held.length > 0 && current !== undefined && !held.includes(current)

          return attempt <= requested && (current === undefined || outdated)
            ? [{ id, attempt, reason: outdated ? 'Unavailable' : 'NotFound' }]
            : []
        })

        return { ids: Array.from(revisions.keys()), retired }
      })
      .pipe(
        Effect.flatMap(({ ids, retired }) =>
          Effect.forEach(retired, ({ id, attempt, reason }) =>
            disconnect(id, attempt, reason),
          ).pipe(
            Effect.flatMap(Fiber.awaitAll),
            Effect.flatMap((results) =>
              results.every(Exit.isSuccess)
                ? send({ _tag: 'Listed', key, ids })
                : send({ _tag: 'ListFailed', key }),
            ),
          ),
        ),
        Effect.catch(() => send({ _tag: 'ListFailed', key })),
        FiberSet.run(listings),
      )

  const dispatch = (request: DesktopNodeRequest) => {
    switch (request._tag) {
      case 'List':
        return list(request.key, latest)
      case 'Connect': {
        if (request.attempt <= latest) {
          return Effect.void
        }

        latest = request.attempt

        const { id, attempt } = request

        return change(
          id,
          Effect.andThen(
            FiberMap.remove(sessions, id),
            FiberMap.run(sessions, id, connect(id, attempt)),
          ),
        )
      }
      case 'Disconnect':
        return disconnect(request.id, request.attempt)
      case 'Wake':
        return Effect.sync(() => {
          for (const [id, { wake }] of active) {
            if (request.verify) {
              wake('Returned')
            } else if (!online.has(id)) {
              wake('Focused')
            }
          }
        })
      default:
        return online.get(request.id)?.(request) ?? send(failure(request, 'Unavailable'))
    }
  }

  return {
    dispatch,
    close: FiberSet.clear(listings).pipe(
      Effect.andThen(FiberSet.clear(controls)),
      Effect.andThen(FiberMap.clear(sessions)),
      Effect.tap(() =>
        Effect.sync(() => {
          latest = 0
        }),
      ),
    ),
  }
})

export const nodeSession = Effect.fnUntraced(function* (
  directory: string,
  send: (line: string) => Effect.Effect<void>,
) {
  let current: string | undefined

  const session = yield* desktopSession(directory, (event) =>
    Effect.suspend(() => (current ? send(nodeEvent(current, event)) : Effect.void)),
  )

  return Effect.fnUntraced(function* (line: string) {
    const frame = readNodeRequest(line)

    if (!frame || (current && current !== frame.document)) {
      return
    }

    if (!frame.request) {
      current = undefined

      yield* session.close

      return
    }

    current = frame.document

    yield* session.dispatch(frame.request)
  })
})
