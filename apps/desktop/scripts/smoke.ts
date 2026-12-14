import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem, Schema } from 'effect'
import electron from 'electron'

const executable = Schema.decodeUnknownSync(Schema.NonEmptyString)(electron)

const page = `<script>
  const code = new URLSearchParams(location.hash.slice(1)).get('token')
  fetch('/session', { method: 'POST', body: code }).then(async (response) => {
    const session = await response.text()
    const live = new WebSocket('ws://' + location.host + '/live')
    live.onopen = () => live.send(session)
  })
</script>`

const workspace = (socket: string, code: string) =>
  Effect.gen(function* () {
    const result = Promise.withResolvers<void>()

    const port = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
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

    return { message: JSON.stringify({ link, socket }), ready: result.promise, server }
  })

const smoke = Effect.gen(function* () {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'ed-' })
  const first = yield* workspace(join(directory, 'first.sock'), 'first')
  const command = [executable, join(import.meta.dir, '..'), `--user-data-dir=${directory}`]
  const primary = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      primary.kill('SIGKILL')

      await primary.exited
    }),
  )

  yield* Effect.tryPromise(async () => {
    const signals = primary.stdout.pipeThrough(new TextDecoderStream()).getReader()

    if (!(await signals.read()).value?.includes('connect')) {
      throw new Error('Electron did not request a workspace')
    }

    await primary.stdin.write(first.message)

    await primary.stdin.end()

    await first.ready
  })
})

await Effect.runPromise(
  smoke.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
)
