import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { accessTokenFile, serverStateFile } from '@harness/contracts/server-state'
import { ConfigProvider, Context, Effect, FileSystem, Layer } from 'effect'
import type { Scope } from 'effect'

import { ServerClient } from './server-client.ts'

const listen = (
  target: { readonly unix: string } | { readonly hostname: string; readonly port: number },
) =>
  Effect.gen(function* () {
    const authorizations: Array<string | null> = []
    const calls: Array<unknown> = []

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          ...target,
          fetch: async (request) => {
            authorizations.push(request.headers.get('authorization'))

            calls.push(await request.json())

            return new Response(null, { status: 500 })
          },
        }),
      ),
      (listener) => Effect.promise(() => listener.stop(true)),
    )

    return { authorizations, calls, url: server.url.href }
  })

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-client-' })
  const socketDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'hs-' })
  const database = join(directory, 'threads.sqlite')
  const stateFile = serverStateFile(database)
  const socket = join(socketDirectory, 'server.sock')
  const server = yield* listen({ unix: socket })
  const loopback = yield* listen({ hostname: '127.0.0.1', port: 0 })

  const publish = (url: string, threadSession?: boolean) =>
    fs.writeFileString(
      stateFile,
      JSON.stringify({ pid: process.pid, url, socket, threadSession }),
      {
        mode: 0o600,
      },
    )

  yield* fs.writeFileString(accessTokenFile(database), 'fixture-token', { mode: 0o600 })

  yield* publish(loopback.url)

  const client = Layer.build(
    ServerClient.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HARNESS_DATABASE: database } })),
      ),
    ),
  ).pipe(Effect.map(Context.get(ServerClient)))

  const requests = () => ({ socket: server.authorizations, loopback: loopback.authorizations })

  return {
    fs,
    stateFile,
    socketDirectory,
    requests,
    publish,
    client,
    advertiseSessions: publish(loopback.url, true),
    calls: server.calls,
  }
})

const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

test('sends the access token through the private socket and nothing to the loopback port', async () => {
  const requests = await run(
    Effect.gen(function* () {
      const { requests: seen, client } = yield* fixture
      const server = yield* client

      yield* Effect.exit(server.GetNewChat())

      return seen()
    }),
  )

  expect(requests).toEqual({ socket: ['Bearer fixture-token'], loopback: [] })
})

test('uses smaller reads only when the local server advertises thread sessions', async () => {
  const calls = await run(
    Effect.gen(function* () {
      const { client, advertiseSessions, calls: seen } = yield* fixture

      const read = Effect.gen(function* () {
        const server = yield* client

        yield* Effect.exit(server.GetThreadSession({ id: ThreadId.make('saved') }))

        yield* Effect.exit(server.GetThreadOptions({ includeAccounts: false }))
      })

      yield* read

      yield* advertiseSessions

      yield* read

      return seen
    }),
  )

  expect(calls).toMatchObject([
    {
      tag: 'GetThread',
      payload: { id: 'saved' },
      headers: [
        ['x-harness-thread-requests', '1'],
        ['x-harness-thread-notices', '1'],
        ['x-harness-side-chats', '1'],
        ['x-harness-room-posts', '1'],
        ['x-harness-thread-stops', '1'],
        ['x-harness-board-review', '1'],
      ],
    },
    { tag: 'GetNewChat' },
    { tag: 'GetThreadSession', payload: { id: 'saved' } },
    { tag: 'GetThreadOptions', payload: { includeAccounts: false } },
  ])
})

test('refuses a socket in a directory that another user can enter', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fs, socketDirectory, requests, client } = yield* fixture

      yield* fs.chmod(socketDirectory, 0o755)

      return { refused: yield* Effect.flip(client), requests: requests() }
    }),
  )

  expect(result.refused).toMatchObject({ _tag: 'UntrustedServerFile', path: expect.any(String) })
  expect(result.requests).toEqual({ socket: [], loopback: [] })
})

test('refuses a server address file that another user can change', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fs, stateFile, requests, client } = yield* fixture

      yield* fs.chmod(stateFile, 0o666)

      return { refused: yield* Effect.flip(client), requests: requests() }
    }),
  )

  expect(result.refused._tag).toBe('UntrustedServerFile')
  expect(result.requests).toEqual({ socket: [], loopback: [] })
})

test('refuses a server address outside the loopback interface', async () => {
  const refused = await run(
    Effect.gen(function* () {
      const { publish, client } = yield* fixture

      yield* publish('http://192.0.2.1:9411/')

      return yield* Effect.flip(client)
    }),
  )

  expect(refused._tag).toBe('UntrustedServerFile')
})

test('refuses a link at the path of the server address file', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fs, stateFile, requests, client } = yield* fixture
      const target = `${stateFile}.target`

      yield* fs.rename(stateFile, target)

      yield* fs.symlink(target, stateFile)

      return { refused: yield* Effect.flip(client), requests: requests() }
    }),
  )

  expect(result.refused._tag).toBe('UntrustedServerFile')
  expect(result.requests).toEqual({ socket: [], loopback: [] })
})
