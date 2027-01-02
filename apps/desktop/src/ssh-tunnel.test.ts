import { beforeAll, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Deferred, Effect, FileSystem, Option, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { loopbackPort, sshServer } from './ssh-server.fixture.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

const echo = (socket: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.listen({
        unix: socket,
        socket: {
          data: (client, bytes) => {
            client.write(bytes)
          },
        },
      }),
    ),
    (server) => Effect.sync(() => server.stop(true)),
  )

const open = Effect.fnUntraced(function* (path: string) {
  const closed = yield* Deferred.make<void>()
  const replies = yield* Queue.unbounded<string>()

  const client = yield* Effect.acquireRelease(
    Effect.promise(() =>
      Bun.connect({
        unix: path,
        socket: {
          data: (_, bytes) => {
            Queue.offerUnsafe(replies, bytes.toString())
          },
          close: () => {
            Deferred.doneUnsafe(closed, Effect.void)
          },
        },
      }),
    ),
    (socket) => Effect.sync(() => socket.end()),
  )

  const ask = (text: string) =>
    Effect.andThen(
      Effect.sync(() => client.write(text)),
      Queue.take(replies),
    )

  return { ask, closed: Deferred.await(closed) }
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'tunnel-' })
  const knownHosts = join(home, 'known_hosts')
  const socket = join(home, 'server.sock')

  const ssh = real
    ? (yield* sshServer).route
    : {
        host: '127.0.0.1',
        port: loopbackPort(),
        user: 'client',
        knownHosts,
        identityFile: join(home, 'key'),
      }

  yield* fs.writeFileString(knownHosts, '', { mode: 0o600 })

  yield* echo(socket)

  const own = Effect.fnUntraced(function* (...flags: ReadonlyArray<'stubborn'>) {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          '--no-env-file',
          '--no-install',
          join(import.meta.dir, 'ssh-owner.fixture.ts'),
          JSON.stringify({ ssh, server: { socket } }),
          ...flags,
        ],
        { detached: false },
      ),
    )

    const path = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

    yield* Effect.addFinalizer(() =>
      fs.remove(dirname(path), { recursive: true, force: true }).pipe(Effect.ignore),
    )

    return { child, ...(yield* open(path)) }
  })

  const abandon = Effect.fnUntraced(function* (...flags: ReadonlyArray<'stubborn'>) {
    const first = yield* own(...flags)
    const second = yield* own(...flags)
    const before = yield* Effect.all([first.ask('first'), second.ask('second')])

    yield* first.child.kill({ killSignal: 'SIGKILL' })

    yield* first.closed

    return { before, sibling: yield* second.ask('still open') }
  })

  return yield* Effect.all(
    { willing: abandon(), stubborn: abandon('stubborn') },
    { concurrency: 'unbounded' },
  )
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(
    scenario.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )
})

test('a tunnel ends with the process that opened it and leaves the tunnel of another one', () => {
  expect(observed.willing).toEqual({ before: ['first', 'second'], sibling: 'still open' })
})

test('a tunnel that ignores the request to stop is killed without touching an identical one', () => {
  expect(observed.stubborn).toEqual({ before: ['first', 'second'], sibling: 'still open' })
})
