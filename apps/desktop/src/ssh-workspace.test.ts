import { beforeAll, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { environmentPath } from '@harness/contracts/workspace-environment'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, FileSystem, Option, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { upload } from '../../server/src/attachments.fixture.ts'
import { connect, id } from '../../server/src/environment-node.fixture.ts'
import {
  WorkspaceClient,
  WorkspaceWatch,
  workspaceFailure,
} from '../../web/src/workspace/services/WorkspaceClient.ts'
import { loopbackPort, sshNode, sshServer } from './ssh-server.fixture.ts'
import { withSshWorkspace } from './ssh-workspace.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

const capture = () => {
  const tunnels: Array<{ child: ChildProcessSpawner.ChildProcessHandle; path: string }> = []

  const observe = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== 'StandardCommand' || command.command !== '/usr/bin/ssh') {
          return yield* Effect.die('Expected the system SSH client')
        }

        const spec = command.args[command.args.indexOf('-L') + 1]
        const [path, remote] = String(spec).split(':')

        if (!path || !remote) {
          return yield* Effect.die('Expected a private local forward')
        }

        const forward = ChildProcess.make(process.execPath, [
          join(import.meta.dir, 'ssh-forward.fixture.ts'),
          path,
          remote,
        ])

        const child = yield* spawner.spawn(real ? command : forward)

        tunnels.push({ child, path })

        return child
      }),
    )

  return { tunnels, observe }
}

const denied = (config: string, credentials: string) =>
  withSshWorkspace(config, credentials, Effect.void).pipe(
    Effect.flip,
    Effect.map(({ reason }) => reason),
  )

const openssh = Effect.fnUntraced(function* (credentials: string, config: string) {
  const fs = yield* FileSystem.FileSystem
  const { route, correct, changed } = yield* sshServer

  yield* fs.writeFileString(config, JSON.stringify(route), { mode: 0o600 })

  yield* fs.writeFileString(route.knownHosts, '')

  const unknown = yield* denied(config, credentials)
  const after = yield* fs.readFileString(route.knownHosts)

  yield* fs.writeFileString(route.knownHosts, changed)

  const rotated = yield* denied(config, credentials)

  yield* fs.writeFileString(route.knownHosts, `@revoked ${correct}`)

  const revoked = yield* denied(config, credentials)

  yield* fs.writeFileString(route.knownHosts, correct)

  yield* fs.writeFileString(
    config,
    JSON.stringify({ ...route, identityFile: join(dirname(config), 'missing') }),
  )

  const unauthorized = yield* denied(config, credentials)

  yield* fs.writeFileString(config, JSON.stringify(route))

  const redial = (change: Effect.Effect<void, unknown>) =>
    Effect.gen(function* () {
      const { tunnels, observe } = capture()

      const failed = yield* withSshWorkspace(
        config,
        credentials,
        Effect.gen(function* () {
          const active = tunnels.at(-1)

          if (!active) {
            return yield* Effect.die('Missing SSH session')
          }

          yield* Effect.orDie(change)

          yield* active.child.kill()

          return yield* Effect.never
        }),
      ).pipe(Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, observe), Effect.flip)

      return { reason: failed.reason, sessions: tunnels.length }
    })

  const replaceable = yield* redial(fs.chmod(dirname(route.knownHosts), 0o770))

  yield* fs.chmod(dirname(route.knownHosts), 0o700)

  const afterDrop = yield* redial(fs.writeFileString(route.knownHosts, changed))

  yield* fs.writeFileString(route.knownHosts, correct)

  return {
    unknown,
    rotated,
    revoked,
    after,
    unauthorized,
    afterDrop,
    replaceable,
  }
})

const stalled = (config: string, credentials: string, cancel: boolean) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>()

    const hold = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
      ChildProcessSpawner.make(() =>
        spawner
          .spawn(ChildProcess.make('/bin/cat', { stdin: 'pipe' }))
          .pipe(Effect.tap((child) => Deferred.succeed(started, child))),
      )

    const opening = yield* denied(config, credentials).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, hold),
      Effect.forkScoped,
    )

    const child = yield* Deferred.await(started)

    const outcome = cancel
      ? yield* Fiber.interrupt(opening).pipe(Effect.as('Cancelled'))
      : yield* TestClock.adjust('12 seconds').pipe(Effect.andThen(Fiber.join(opening)))

    return { outcome, running: yield* child.isRunning }
  }).pipe(Effect.provide(TestClock.layer()))

const holdReply = Effect.fnUntraced(function* (path: string) {
  const waiting = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const send = async (input: Request | URL | string, init?: RequestInit) => {
    const reply = await fetch(input, init)

    if (new URL(reply.url).pathname !== path) {
      return reply
    }

    const body = await reply.arrayBuffer()

    Deferred.doneUnsafe(waiting, Effect.void)

    await Effect.runPromise(Deferred.await(release))

    return new Response(body, { headers: reply.headers, status: reply.status })
  }

  const resume = Deferred.succeed(release, undefined)

  yield* Effect.addFinalizer(() => resume)

  return {
    intercept: Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(send, { preconnect: fetch.preconnect }),
    ),
    waiting: Deferred.await(waiting),
    resume,
  }
})

const mismatchGate = Effect.fnUntraced(function* (config: string, credentials: string) {
  const proof = yield* holdReply(environmentPath)
  let entered = false

  const consume = Effect.sync(() => {
    entered = true
  }).pipe(Effect.andThen(Effect.never))

  const opening = yield* withSshWorkspace(config, credentials, consume).pipe(
    proof.intercept,
    Effect.flip,
    Effect.forkScoped,
  )

  yield* proof.waiting

  yield* Effect.yieldNow

  yield* proof.resume

  const result = yield* Fiber.join(opening)

  return { reason: result.reason, entered }
})

const interruptedRead = Effect.fnUntraced(function* (config: string, credentials: string) {
  const reply = yield* holdReply(workspaceRpcPath)
  const { tunnels, observe } = capture()

  const read = Effect.gen(function* () {
    const client = yield* WorkspaceClient
    const active = tunnels.at(-1)

    if (!active) {
      return yield* Effect.die('Missing SSH session')
    }

    const call = yield* client
      .GetThread({ id })
      .pipe(Effect.mapError(workspaceFailure), Effect.flip, Effect.forkScoped)

    yield* reply.waiting

    yield* active.child.kill()

    const rejected = yield* Fiber.join(call)

    yield* reply.resume

    return rejected.reason
  })

  return yield* withSshWorkspace(config, credentials, read).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, observe),
    reply.intercept,
  )
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const a = yield* sshNode('first')
  const b = yield* sshNode('second')
  const directory = dirname(a.credentials)
  const config = join(directory, 'route')

  const options = {
    host: '127.0.0.1',
    port: loopbackPort(),
    user: 'client',
    identityFile: join(directory, 'client'),
    knownHosts: join(directory, 'known_hosts'),
  }

  yield* fs.writeFileString(config, JSON.stringify({ ...options, host: '-oProxyCommand=other' }), {
    mode: 0o600,
  })

  const injection = yield* denied(config, a.credentials)

  yield* fs.writeFileString(config, JSON.stringify(options))

  yield* fs.writeFileString(options.knownHosts, '', { mode: 0o600 })

  const unreachable = yield* denied(config, a.credentials)
  const timeout = yield* stalled(config, a.credentials, false)
  const cancel = yield* stalled(config, a.credentials, true)
  const trust = real ? yield* openssh(a.credentials, config) : undefined
  const mismatch = join(directory, 'mismatch')

  const changed = (yield* fs.readFileString(a.credentials)).replace(
    a.server.environmentId,
    b.server.environmentId,
  )

  yield* fs.writeFileString(mismatch, changed, { mode: 0o600 })

  const missing = join(directory, 'missing')

  const invalid = (yield* fs.readFileString(a.credentials)).replace(
    a.socket,
    join(directory, 'absent', 'server.sock'),
  )

  yield* fs.writeFileString(missing, invalid, { mode: 0o600 })

  const absent = yield* denied(config, missing).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, capture().observe),
  )

  const { tunnels, observe } = capture()

  const wrong = yield* mismatchGate(config, mismatch).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, observe),
  )

  const retired = yield* interruptedRead(config, a.credentials)

  const first = Effect.gen(function* () {
    const client = yield* WorkspaceClient
    const pull = yield* (yield* WorkspaceWatch).pipe(Stream.rechunk(1), Stream.toPull)
    const [initial] = yield* pull
    const attachment = yield* client.UploadAttachment(upload)
    const read = yield* client.GetThread({ id })
    const active = tunnels.at(-1)

    if (!active) {
      return yield* Effect.die('No active tunnel')
    }

    const other = yield* withSshWorkspace(
      config,
      b.credentials,
      Effect.gen(function* () {
        const second = yield* WorkspaceClient

        yield* fs.writeFileString(a.credentials, yield* fs.readFileString(b.credentials))

        yield* active.child.kill()

        return yield* second.GetThread({ id })
      }),
    )

    const [stale] = yield* pull
    const [fresh] = yield* pull

    const receipt = yield* client.SubmitThreadInput({
      id,
      inputId: InputId.make('ssh-input'),
      text: 'remote',
      attachmentIds: [attachment.id],
    })

    return { initial, read, other, stale, fresh, receipt }
  })

  const result = yield* withSshWorkspace(config, a.credentials, first).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, observe),
  )

  const direct = yield* connect(a.server.target)

  const completed = yield* direct.watch(id).pipe(
    Stream.filter((view) => view.status === 'Done'),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

  const running = yield* Effect.forEach(tunnels, ({ child }) => child.isRunning)
  const remaining = yield* Effect.forEach(tunnels, ({ path }) => fs.exists(dirname(path)))

  return {
    injection,
    unreachable,
    timeout,
    cancel,
    trust,
    wrong,
    retired,
    absent,
    result,
    completed,
    running,
    remaining,
    requests: a.server.provider.requests.length,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('rejects SSH options as hosts and never uses TCP when the SSH server is unavailable', () => {
  expect(observed.injection).toBe('Configuration')
  expect(observed.unreachable).toBe('Connection')
})

test('a stalled opening reaps the child both at its deadline and on explicit cancellation', () => {
  expect(observed.timeout).toEqual({ outcome: 'Timeout', running: false })
  expect(observed.cancel).toEqual({ outcome: 'Cancelled', running: false })
})

test.if(real)('rejects unknown and changed SSH host keys without enrolling them', () => {
  expect(observed.trust).toEqual({
    unknown: 'HostKey',
    rotated: 'HostKey',
    revoked: 'HostKey',
    afterDrop: { reason: 'HostKey', sessions: 2 },
    replaceable: { reason: 'Configuration', sessions: 1 },
    after: '',
    unauthorized: 'Authentication',
  })
})

test('a successful SSH login with a missing server socket cannot fall back to its live TCP listener', () => {
  expect(observed.absent).toBe('Unavailable')
})

test('rejects an incorrect environment before giving the consumer a client', () => {
  expect(observed.wrong.reason).toBe('EnvironmentMismatch')
  expect(observed.wrong.entered).toBe(false)
})

test('losing the tunnel rejects a pending HTTP reply without an open watch', () => {
  expect(observed.retired).toBe('Unavailable')
})

test('keeps the last workspace during a tunnel loss, isolates the sibling and proves the new route', () => {
  const { initial, other, stale, fresh, read } = observed.result

  expect(initial.threads.map((thread) => thread.id)).toEqual([id])
  expect(read.id).toBe(id)
  expect(other.id).toBe(id)
  expect(other.cwd).not.toBe(read.cwd)
  expect(stale.reconnecting).toBe(true)
  expect(stale.threads).toEqual(initial.threads)
  expect(fresh.reconnecting).toBeUndefined()
  expect(fresh.threads).toEqual(initial.threads)
})

test('closing the transport reaps its processes and sockets but the node finishes one submitted run', () => {
  expect(observed.result.receipt).toBe(InputId.make('ssh-input'))
  expect(observed.running).toEqual([false, false, false, false])
  expect(observed.remaining).not.toContain(true)
  expect(observed.completed.timeline).toMatchObject([{ text: 'remote' }, { text: 'first' }])
  expect(observed.requests).toBe(1)
})
