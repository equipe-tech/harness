import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem, Schema, Stream } from 'effect'
import electron from 'electron'

const executable = Schema.decodeUnknownSync(Schema.NonEmptyString)(electron)

const page = `<script>
  const code = new URLSearchParams(location.hash.slice(1)).get('token')
  fetch('/session', { method: 'POST', body: code }).then(async (response) => {
    const session = await response.text()
    const live = new WebSocket('ws://' + location.host + '/live')
    live.onopen = () => live.send(session)
    live.onclose = () => fetch('/retry', { headers: { Authorization: session } })
  })
</script>`

const workspace = (socket: string, code: string) =>
  Effect.gen(function* () {
    const result = Promise.withResolvers<void>()
    let contacts = 0

    const port = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        contacts += 1

        result.reject(new Error('Desktop contacted the unverified TCP listener'))

        return new Response(null, { status: 403 })
      },
    })

    yield* Effect.addFinalizer(() => Effect.promise(() => port.stop(true)))

    const server = Bun.serve({
      unix: socket,
      async fetch(request, listener) {
        const { pathname } = new URL(request.url)

        if (pathname === '/pair') {
          return new Response(page, { headers: { 'content-type': 'text/html' } })
        }

        if (pathname === '/session' && (await request.text()) === code) {
          return new Response('fixture-session')
        }

        if (pathname === '/live' && listener.upgrade(request)) {
          return
        }

        return new Response(null, { status: 404 })
      },
      websocket: {
        message(_client, data) {
          if (data === 'fixture-session') {
            result.resolve()
          } else {
            result.reject(new Error('The workspace did not redeem its pairing code'))
          }
        },
      },
    })

    yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))

    const link = new URL(`/pair#token=${code}`, port.url).href

    return {
      message: JSON.stringify({ link, socket, owned: false, upgrade: false }),
      ready: result.promise,
      server,
      contacts: () => contacts,
    }
  })

const smoke = Effect.gen(function* () {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'ed-' })
  const first = yield* workspace(join(directory, 'first.sock'), 'first')
  const second = yield* workspace(join(directory, 'second.sock'), 'second')
  const command = [executable, join(import.meta.dir, '..'), `--user-data-dir=${directory}`]
  const primary = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      primary.kill('SIGKILL')

      await primary.exited
    }),
  )

  yield* Effect.tryPromise(async () => {
    const lines = Stream.fromAsyncIterable(primary.stdout, () => new Error('Window closed')).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line === 'connect'),
      Stream.toAsyncIterable,
    )

    const signals = lines[Symbol.asyncIterator]()

    const pair = async (connection: typeof first) => {
      if ((await signals.next()).done) {
        throw new Error('The primary instance exited before requesting a workspace')
      }

      await primary.stdin.write(`${connection.message}\n`)

      await primary.stdin.flush()

      await connection.ready
    }

    await pair(first)

    await first.server.stop(true)

    const relaunch = Bun.spawn(command, {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })

    const output = await new Response(relaunch.stdout).text()

    if ((await relaunch.exited) !== 0 || output.includes('connect')) {
      throw new Error('The second instance tried to take ownership')
    }

    await pair(second)

    if (first.contacts() + second.contacts() !== 0) {
      throw new Error('A desktop request escaped the private socket')
    }
  })
})

await Effect.runPromise(
  smoke.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
)
