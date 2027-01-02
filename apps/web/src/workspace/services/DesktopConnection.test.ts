import { expect, test } from 'bun:test'

import type { DesktopNodeEvent, DesktopNodeRequest } from '@harness/contracts/desktop-nodes'
import { EnvironmentId, ThreadId } from '@harness/contracts/ids'
import { confirmWorkspaceFrame, workspaceProof } from '@harness/contracts/workspace-sync'
import type { WireWorkspace, WorkspaceState } from '@harness/contracts/workspace-sync'
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Queue,
  Redacted,
  Scope,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'

import { pairedEnvironment } from '../../access.fixture.ts'
import { threadSummary, workspaceOf } from '../../app-scene.test-utils.ts'
import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { desktopNodes } from './DesktopConnection.ts'
import { workspaceRecoveryReports, WorkspaceVerifier } from './workspace-recovery.ts'
import { WorkspaceWatch } from './WorkspaceClient.ts'

type Watch = Extract<DesktopNodeRequest, { _tag: 'Watch' }>

const id = EnvironmentId.make(pairedEnvironment.id)

const cursor = {
  checkpoint: { epoch: 'a'.repeat(32), sequence: 7 },
  epoch: 'live',
  sequence: 1,
  fingerprint: 'held',
}

const row = threadSummary({ id: ThreadId.make('other'), title: 'Verified' })
const verified = workspaceOf(row)
const replacement = workspaceOf({ ...row, title: 'Changed' })

const remote = Effect.gen(function* () {
  const requests = yield* Queue.unbounded<Watch>()
  const credits = yield* Queue.unbounded<string>()
  const cancelled: Array<string> = []
  let deliver: ((event: DesktopNodeEvent) => void) | undefined
  let attempt = 0

  const state = (state: 'Online' | 'Reconnecting') =>
    deliver?.({ _tag: 'State', id, state, attempt, generation: crypto.randomUUID() })

  const nodes = desktopNodes({
    subscribe: (listener) => {
      deliver = listener

      return () => {
        deliver = undefined
      }
    },
    send: (request) => {
      switch (request._tag) {
        case 'Connect':
          attempt = request.attempt

          state('Online')

          break
        case 'Watch':
          Queue.offerUnsafe(requests, request)

          break
        case 'Ack':
          Queue.offerUnsafe(credits, request.key)

          break
        case 'Cancel':
          cancelled.push(request.key)

          break
        default:
          throw new Error(request._tag)
      }
    },
  })

  if (!nodes) {
    return yield* Effect.die('Missing desktop bridge')
  }

  yield* Effect.promise(() => nodes.connect(id))

  const owner = yield* Scope.fork(yield* Effect.scope)
  const context = yield* Scope.provide(Layer.build(nodes.connection(id)), owner)
  const workspace = Context.get(context, WorkspaceWatch)
  const pull = yield* Stream.toPull(Stream.provideContext(workspace, context))
  const next = Effect.forkScoped(pull, { startImmediately: true })
  const request = Queue.take(requests)
  const credit = Queue.take(credits)

  const frame = (watch: Watch, value: WireWorkspace) =>
    deliver?.({ ...watch, _tag: 'Frame', value })

  const initial = yield* next
  const watch = yield* request

  frame(watch, { ...verified, sync: { _tag: 'Snapshot', cursor } })

  expect(yield* Fiber.join(initial)).toEqual([verified])
  expect(yield* credit).toBe(watch.key)

  const reconnect = () => {
    state('Reconnecting')

    state('Online')
  }

  const fail = () => deliver?.({ ...watch, _tag: 'Failed', reason: 'Unavailable' })

  return { watch, frame, reconnect, next, pull, request, credit, cancelled, owner, fail }
})

const run = <E>(scenario: Effect.Effect<void, E, Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide([TestClock.layer(), Logger.layer([])]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('a paused watch discards an old generation queued before the next pull', () =>
  Effect.gen(function* () {
    const { watch, frame, credit, reconnect, pull, next, request } = yield* remote

    frame(watch, replacement)

    expect(yield* credit).toBe(watch.key)

    reconnect()

    expect(yield* pull).toMatchObject([{ ...verified, reconnecting: true }])

    yield* next

    yield* TestClock.adjust('1 second')

    expect((yield* request).rpc.resume).toBe(JSON.stringify(cursor))
  }).pipe(run))

test('retiring a connection cancels a paused watch without another pull', () =>
  Effect.gen(function* () {
    const { watch, owner, cancelled } = yield* remote

    yield* Scope.close(owner, Exit.void)

    expect(cancelled).toEqual([watch.key])
  }).pipe(run))

test('a generation retired during resume verification cannot confirm the list or advance its cursor', () =>
  Effect.gen(function* () {
    const { reconnect, next, frame, pull, request } = yield* remote
    const proof = yield* workspaceProof(replacement)
    const changed = { ...cursor, sequence: 2, fingerprint: 'changed' }
    const verificationStarted = yield* Deferred.make<WorkspaceState | undefined>()
    const releaseVerification = yield* Deferred.make<void>()

    const verify: typeof confirmWorkspaceFrame = (base, candidate, resuming) =>
      Effect.gen(function* () {
        const state = yield* confirmWorkspaceFrame(base, candidate, resuming)

        if (candidate.sync?._tag === 'Delta') {
          yield* Deferred.succeed(verificationStarted, state)

          yield* Deferred.await(releaseVerification)
        }

        return state
      })

    reconnect()

    expect(yield* pull).toMatchObject([{ ...verified, reconnecting: true }])

    const pending = yield* next.pipe(Effect.provideService(WorkspaceVerifier, verify))

    yield* TestClock.adjust('1 second')

    const resume = yield* request

    frame(resume, {
      ...replacement,
      sync: {
        _tag: 'Delta',
        from: cursor,
        cursor: changed,
        indices: [0],
        removals: [],
        proof,
      },
    })

    expect(yield* Deferred.await(verificationStarted)).toEqual({
      workspace: replacement,
      cursor: changed,
    })

    reconnect()

    yield* Deferred.succeed(releaseVerification, undefined)

    yield* TestClock.adjust('2 seconds')

    expect(pending.pollUnsafe()).toBeUndefined()

    const retry = yield* request
    const fresh = workspaceOf({ ...row, title: 'Fresh' })

    expect(retry.rpc.resume).toBe(JSON.stringify(cursor))

    frame(retry, {
      ...fresh,
      sync: { _tag: 'Snapshot', cursor: { ...cursor, sequence: 3, fingerprint: 'fresh' } },
    })

    expect(yield* Fiber.join(pending)).toEqual([{ ...fresh, reconnectGeneration: 1 }])
  }).pipe(run))

test('an offline connection returns on its own, but not after a disconnect', () => {
  const sent: Array<DesktopNodeRequest> = []
  const states: Array<string> = []
  let deliver: ((event: DesktopNodeEvent) => void) | undefined

  const nodes = desktopNodes({
    subscribe: (listener) => {
      deliver = listener

      return () => {
        deliver = undefined
      }
    },
    send: (request) => {
      sent.push(request)
    },
  })

  const state = (state: 'Offline' | 'Online', attempt: number) =>
    deliver?.({ _tag: 'State', id, state, attempt, generation: crypto.randomUUID() })

  nodes?.subscribe((event) => states.push(event.state))

  void nodes?.connect(id)

  state('Offline', 1)

  state('Online', 1)

  state('Offline', 1)

  void nodes?.connect(id)

  state('Online', 1)

  state('Offline', 2)

  nodes?.disconnect(id)

  state('Online', 2)

  expect(states).toEqual(['Offline', 'Online', 'Offline', 'Offline', 'Offline'])

  expect(sent).toEqual([
    { _tag: 'Connect', id, attempt: 1 },
    { _tag: 'Connect', id, attempt: 2 },
    { _tag: 'Disconnect', id, attempt: 2 },
  ])
})

test('a late online state cannot revive a connection that needs the user', () => {
  for (const refusal of ['Revalidate', 'Unavailable'] as const) {
    const sent: Array<DesktopNodeRequest> = []
    const states: Array<string> = []
    let deliver: ((event: DesktopNodeEvent) => void) | undefined

    const nodes = desktopNodes({
      subscribe: (listener) => {
        deliver = listener

        return () => {
          deliver = undefined
        }
      },
      send: (request) => {
        sent.push(request)
      },
    })

    nodes?.subscribe(({ state }) => states.push(state))

    void nodes?.connect(id)

    for (const state of [refusal, 'Online'] as const) {
      deliver?.({ _tag: 'State', id, state, attempt: 1, generation: crypto.randomUUID() })
    }

    void nodes?.connect(id)

    expect(states).toEqual([refusal])

    expect(sent).toEqual([
      { _tag: 'Connect', id, attempt: 1 },
      { _tag: 'Connect', id, attempt: 2 },
    ])
  }
})

test('a remote recovery does not report an outage to the local server', () => {
  const calls = workspaceRequests('ReportWorkspaceRecovery')
  const reports: Array<string> = []

  const local = workspaceRecoveryReports(Redacted.make('local')).pipe(
    Layer.provide(workspaceHttp(calls)),
    Layer.provide(
      calls.toLayer({
        ReportWorkspaceRecovery: ({ outcome }) =>
          Effect.sync(() => {
            reports.push(outcome)
          }),
      }),
    ),
  )

  return Effect.gen(function* () {
    const { fail, next, frame, pull, request } = yield* remote

    fail()

    yield* pull

    const pending = yield* next

    yield* TestClock.adjust('1 second')

    frame(yield* request, replacement)

    expect(yield* Fiber.join(pending)).toMatchObject([replacement])

    yield* TestClock.adjust('2 seconds')

    expect(reports).toEqual([])
  }).pipe(Effect.provide(local), run)
})
