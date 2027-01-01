import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { id } from '../../server/src/environment-node.fixture.ts'
import { workspaceFailure } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { bridge, register } from './desktop-nodes.fixture.ts'

const request = { id, inputId: InputId.make('in-flight'), text: 'Original' }

const teardown = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>()
  const released = yield* Deferred.make<void>()
  let hold = false

  const pause = Effect.suspend(() =>
    hold
      ? Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(released))
      : Effect.void,
  )

  const delay = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) =>
      spawner.spawn(command).pipe(Effect.tap(() => Effect.addFinalizer(() => pause))),
    )

  return {
    delay,
    closing: Deferred.await(entered),
    release: Deferred.succeed(released, undefined),
    hold: () => {
      hold = true
    },
  }
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'recovery-' })
  const directory = join(home, 'nodes')
  const started = yield* Deferred.make<void>()
  const finish = yield* Deferred.make<void>()

  const gate = Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(finish))

  const a = yield* register('first', directory, gate)
  const b = yield* register('second', directory)
  const slow = yield* teardown

  const desktop = yield* bridge(directory).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, slow.delay),
  )

  const left = yield* desktop.open(a.id)
  const right = yield* desktop.open(b.id)

  yield* left.connect

  yield* right.connect

  const first = desktop.tunnels[0]

  if (!first) {
    return yield* Effect.die('Missing first tunnel')
  }

  desktop.hold()

  const sending = yield* left.rpc
    .SubmitThreadInput(request)
    .pipe(Effect.mapError(workspaceFailure), Effect.flip, Effect.forkScoped)

  const receipt = yield* desktop.held

  yield* Deferred.await(started)

  yield* first.child.kill()

  const lost = yield* Fiber.join(sending)

  yield* desktop.reconnected

  desktop.deliver(receipt)

  const echo = yield* left.rpc.GetThread({ id })

  slow.hold()

  desktop.nodes.disconnect(a.id)

  const listing = desktop.nodes.list()

  const sibling = yield* slow.closing.pipe(
    Effect.andThen(right.rpc.GetThread({ id })),
    Effect.ensuring(slow.release),
  )

  yield* Effect.promise(() => listing)

  yield* desktop.close

  const activity = yield* Stream.toPull(a.server.working)
  const [active] = yield* activity

  yield* Deferred.succeed(finish, undefined)

  const [idle] = yield* activity
  const reopened = yield* bridge(directory)
  const target = yield* reopened.open(a.id)

  yield* target.connect

  const confirmed = yield* target.rpc.SubmitThreadInput(request)
  const completed = yield* target.rpc.GetThread({ id })

  yield* reopened.close

  const running = yield* Effect.forEach(
    [...desktop.tunnels, ...reopened.tunnels],
    ({ child }) => child.isRunning,
  )

  return {
    lost,
    echo,
    sibling,
    active,
    idle,
    confirmed,
    completed,
    running,
    calls: a.server.provider.requests.length,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('a lost receipt reconciles only with the owning node, even after the window closes', () => {
  const { lost, echo, active, idle, confirmed, completed, calls } = observed

  expect(lost.reason).toBe('Unavailable')
  expect(echo.timeline).toMatchObject([{ inputId: 'in-flight', text: 'Original' }])
  expect([active, idle]).toEqual([true, false])
  expect(confirmed).toBe(request.inputId)
  expect(completed.status).toBe('Done')
  expect(completed.timeline).toMatchObject([{ text: 'Original' }, { text: 'first' }])
  expect(calls).toBe(1)
})

test('a second node serves its own thread before the first tunnel finishes closing', () => {
  expect(observed.sibling.id).toBe(id)
  expect(observed.sibling.timeline).toEqual([])
  expect(observed.running).not.toContain(true)
})
