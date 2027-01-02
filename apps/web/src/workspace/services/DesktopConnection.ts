import { DesktopCommand, DesktopWatch } from '@harness/contracts/desktop-nodes'
import type {
  DesktopNodeBridge,
  DesktopNodeEvent,
  DesktopNodeRequest,
  DesktopNodeState,
} from '@harness/contracts/desktop-nodes'
import { GitHubRemote } from '@harness/contracts/github-links'
import type { EnvironmentId } from '@harness/contracts/ids'
import {
  WorkspaceError,
  workspaceRpcPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { workspaceResumeHeader } from '@harness/contracts/workspace-sync'
import { Deferred, Effect, Exit, Layer, Option, Queue, Schema, Scope, Stream } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import type { HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import type { RpcMessage } from 'effect/rpc'

import { refused, WorkspaceTransport } from './EnvironmentConnection.ts'
import { ReportRecovery } from './workspace-recovery.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

type Listener = (state: DesktopNodeState) => void

type Target = Extract<DesktopNodeRequest, { _tag: 'Ack' }>

type Operation = Extract<DesktopNodeRequest, { _tag: 'Command' | 'Watch' | 'Prepare' }>

type ResponseEvent = Extract<DesktopNodeEvent, { generation: string; key: string }>

const repository = Schema.is(GitHubRemote)
const knownReason = Schema.is(WorkspaceError.fields.reason)
const readRequest = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopCommand))
const readWatch = Schema.decodeUnknownOption(DesktopWatch)
const unavailableNode = () => new WorkspaceError({ reason: 'Unavailable' })
const terminal = new Set<DesktopNodeState['state']>(['Offline', 'Unavailable', 'Revalidate'])

const reasonOf = (reply: ResponseEvent) =>
  reply._tag === 'Failed' && knownReason(reply.reason) ? reply.reason : 'Unavailable'

const requestOf = (request: HttpClientRequest.HttpClientRequest) => {
  if (request.method !== 'POST' || request.body._tag !== 'Uint8Array') {
    return
  }

  const rpc = Option.getOrUndefined(readRequest(new TextDecoder().decode(request.body.body)))

  if (
    !rpc ||
    request.url !== (rpc.tag === 'UploadAttachment' ? workspaceUploadPath : workspaceRpcPath)
  ) {
    return
  }

  return rpc
}

const relay = (bridge: DesktopNodeBridge) => {
  const listeners = new Set<Listener>()
  const generations = new Map<EnvironmentId, string>()
  const attempts = new Map<EnvironmentId, number>()
  const settled = new Set<EnvironmentId>()
  let latest = 0
  const pending = new Map<string, (event: DesktopNodeEvent) => void>()

  const receiveEvent = (event: DesktopNodeEvent) => {
    if (event._tag !== 'State') {
      pending.get(event.key)?.(event)

      return
    }

    const { id, state, reason, attempt } = event

    if (attempt !== attempts.get(id)) {
      return
    }

    settled.delete(id)

    if (state === 'Offline') {
      settled.add(id)
    } else if (terminal.has(state)) {
      attempts.delete(id)
    }

    if (state === 'Online') {
      generations.set(id, event.generation)
    } else {
      generations.delete(id)
    }

    for (const receive of pending.values()) {
      receive(event)
    }

    for (const listener of listeners) {
      listener({ id, state, ...(reason && { reason }) })
    }
  }

  bridge.subscribe(receiveEvent)

  const subscribe = (listener: Listener) => {
    listeners.add(listener)

    return () => {
      listeners.delete(listener)
    }
  }

  const list = () =>
    new Promise<ReadonlyArray<EnvironmentId>>((resolve, reject) => {
      const key = crypto.randomUUID()

      pending.set(key, (event) => {
        if (event._tag === 'Listed' || event._tag === 'ListFailed') {
          pending.delete(key)

          if (event._tag === 'Listed') {
            resolve(event.ids)
          } else {
            reject(unavailableNode())
          }
        }
      })

      bridge.send({ _tag: 'List', key })
    })

  const connect = (id: EnvironmentId) =>
    new Promise<void>((resolve) => {
      if (generations.has(id)) {
        resolve()

        return
      }

      const unsubscribe = subscribe((event) => {
        if (event.id === id && event.state !== 'Connecting' && event.state !== 'Reconnecting') {
          unsubscribe()

          resolve()
        }
      })

      if (!attempts.has(id) || settled.has(id)) {
        latest += 1

        attempts.set(id, latest)

        settled.delete(id)

        bridge.send({ _tag: 'Connect', id, attempt: latest })
      }
    })

  const disconnect = (id: EnvironmentId) => {
    const attempt = attempts.get(id)

    if (attempt !== undefined) {
      bridge.send({ _tag: 'Disconnect', id, attempt })

      receiveEvent({
        _tag: 'State',
        id,
        attempt,
        state: 'Offline',
        generation: crypto.randomUUID(),
      })

      attempts.delete(id)
    }
  }

  const watchReady = (id: EnvironmentId) =>
    Effect.callback<void>((resume) => {
      if (generations.has(id)) {
        resume(Effect.void)

        return
      }

      const unsubscribe = subscribe((event) => {
        if (event.id === id && event.state === 'Online') {
          unsubscribe()

          resume(Effect.void)
        }
      })

      return Effect.sync(unsubscribe)
    })

  const request = ({ id, key, generation, ...operation }: Operation) => {
    const target = { id, key, generation }
    const stale = (): ResponseEvent => ({ _tag: 'Failed', ...target, reason: 'Unavailable' })

    return Stream.callback<ResponseEvent>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let active = true

          const receive = (event: DesktopNodeEvent) => {
            if (!('id' in event) || event.id !== id || !active) {
              return
            }

            if (event._tag === 'State') {
              if (generations.get(id) !== generation) {
                active = false

                Queue.offerUnsafe(queue, stale())
              }

              return
            }

            if (event.generation === generation) {
              active = event._tag === 'Frame'

              Queue.offerUnsafe(queue, event)
            }
          }

          pending.set(key, receive)

          if (generations.get(id) === generation) {
            bridge.send({ ...target, ...operation })
          } else {
            receive(stale())
          }

          return () => {
            pending.delete(key)

            if (active) {
              bridge.send({ ...target, _tag: 'Cancel' })
            }
          }
        }),
        (cancel) => Effect.sync(cancel),
      ),
    ).pipe(
      Stream.map((event) => (generations.get(id) === generation ? event : stale())),
      Stream.takeUntil((event) => event._tag !== 'Frame'),
    )
  }

  const once = (operation: Operation) =>
    request(operation).pipe(Stream.runHead, Effect.map(Option.getOrThrow))

  const target = (id: EnvironmentId) => {
    const generation = generations.get(id)

    return generation ? { id, key: crypto.randomUUID(), generation } : undefined
  }

  const prepare = async (
    id: EnvironmentId,
    owner: string,
    name: string,
  ): Promise<{ project: string } | { reason: string }> => {
    const current = target(id)

    if (!current) {
      return { reason: 'Unavailable' }
    }

    if (!repository({ owner, name })) {
      return { reason: 'InvalidInput' }
    }

    const reply = await Effect.runPromise(once({ ...current, _tag: 'Prepare', owner, name }))

    if (current.generation !== generations.get(id)) {
      return { reason: 'CloneUnconfirmed' }
    }

    return reply._tag === 'Prepared'
      ? { project: reply.project }
      : { reason: reply._tag === 'Failed' ? reply.reason : 'Unavailable' }
  }

  const command = (id: EnvironmentId, input: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const current = target(id)
      const rpc = requestOf(input)

      if (!current) {
        return yield* refused(input, unavailableNode())
      }

      if (!rpc) {
        return yield* refused(input, new WorkspaceError({ reason: 'ReadOnly' }))
      }

      const reply = yield* once({ ...current, _tag: 'Command', rpc })

      if (reply._tag !== 'Reply' || current.generation !== generations.get(id)) {
        return yield* refused(input, new WorkspaceError({ reason: reasonOf(reply) }))
      }

      return HttpClientResponse.fromWeb(
        input,
        new Response(reply.body, { headers: { 'content-type': 'application/json' } }),
      )
    })

  const acknowledge = (target: Target) => Effect.sync(() => bridge.send(target))

  const protocol = (id: EnvironmentId) =>
    Layer.effect(
      RpcClient.Protocol,
      RpcClient.Protocol.make((write) =>
        Effect.succeed({
          codecFor: RpcSerialization.json.codecFor,
          supportsAck: false,
          supportsTransferables: false,
          send: (clientId, message) => {
            if (message._tag !== 'Request') {
              return Effect.void
            }

            const deliver = (response: RpcMessage.FromServerEncoded) => write(clientId, response)
            const requestId = message.id

            const fail = (reason: WorkspaceError['reason']) =>
              deliver({
                _tag: 'Exit',
                requestId,
                exit: {
                  _tag: 'Failure',
                  cause: [{ _tag: 'Fail', error: { _tag: 'WorkspaceError', reason } }],
                },
              })

            return Effect.gen(function* () {
              const resume = message.headers.find(([key]) => key === workspaceResumeHeader)?.[1]

              const rpc = Option.getOrUndefined(
                readWatch({ ...message, ...(resume && { resume }) }),
              )

              if (!rpc) {
                return yield* fail('ReadOnly')
              }

              yield* watchReady(id)

              const current = target(id)

              if (!current) {
                return yield* fail('Unavailable')
              }

              return yield* request({ ...current, _tag: 'Watch', rpc }).pipe(
                Stream.runForEach((reply) => {
                  if (reply._tag === 'Frame') {
                    return deliver({ _tag: 'Chunk', requestId, values: [reply.value] }).pipe(
                      Effect.andThen(acknowledge({ ...current, _tag: 'Ack' })),
                    )
                  }

                  if (reply._tag === 'End') {
                    return deliver({
                      _tag: 'Exit',
                      requestId,
                      exit: { _tag: 'Success', value: null },
                    })
                  }

                  return fail(reasonOf(reply))
                }),
              )
            })
          },
        }),
      ),
    )

  const watchGeneration = (id: EnvironmentId) => {
    let generation = generations.get(id)
    const current = () => generation === generations.get(id)

    const retired = Effect.callback<never, WorkspaceError>((resume) => {
      const unsubscribe = subscribe((state) => {
        if (state.id !== id) {
          return
        }

        generation ??= generations.get(id)

        if (!current()) {
          unsubscribe()

          resume(Effect.fail(unavailableNode()))
        }
      })

      return Effect.sync(unsubscribe)
    })

    return { current, retired }
  }

  const guard =
    (id: EnvironmentId, owner: Scope.Scope, closed: Deferred.Deferred<never>) =>
    <A, E>(stream: Stream.Stream<A, E>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(closed)) {
            return yield* Effect.interrupt
          }

          const lease = yield* Effect.acquireRelease(Scope.fork(owner), Scope.close)
          const { current, retired } = watchGeneration(id)
          const watched = stream.pipe(Stream.interruptWhen(retired))
          const pull = yield* Scope.provide(Stream.toPull(watched), lease)

          return Stream.fromPull(Effect.succeed(pull)).pipe(
            Stream.tap(() => {
              if (Deferred.isDoneUnsafe(closed)) {
                return Effect.interrupt
              }

              return current() ? Effect.void : Effect.fail(unavailableNode())
            }),
          )
        }),
      )

  const connection = (id: EnvironmentId) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const owner = yield* Scope.make()
        const closed = yield* Deferred.make<never>()
        const disconnect = Effect.andThen(Deferred.interrupt(closed), Scope.close(owner, Exit.void))

        yield* Effect.addFinalizer(() => disconnect)

        const confirm = Effect.suspend(() =>
          generations.has(id) && !Deferred.isDoneUnsafe(closed)
            ? Effect.void
            : Effect.fail(unavailableNode()),
        )

        const http = HttpClient.makeWith(
          (input: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
            Effect.flatMap(input, (request) =>
              confirm.pipe(
                Effect.andThen(command(id, request)),
                Effect.raceFirst(Deferred.await(closed)),
                Effect.catchTag('WorkspaceError', (error) => Effect.fail(refused(request, error))),
              ),
            ),
          Effect.succeed,
        )

        return Layer.mergeAll(
          Layer.succeed(WorkspaceTransport, { confirm, disconnect }),
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.succeed(ReportRecovery, ReportRecovery.defaultValue()),
          workspaceWatches(protocol(id), {
            token: () => undefined,
            lock: () => undefined,
            guard: guard(id, owner, closed),
          }),
        )
      }),
    )

  return { list, connect, disconnect, subscribe, prepare, connection }
}

const clients = new WeakMap<DesktopNodeBridge, ReturnType<typeof relay>>()

export const desktopNodes = (
  bridge: DesktopNodeBridge | undefined = globalThis.harnessDesktop?.nodes,
) => {
  if (!bridge) {
    return
  }

  const connected = clients.get(bridge)

  if (connected) {
    return connected
  }

  const nodes = relay(bridge)

  clients.set(bridge, nodes)

  return nodes
}
