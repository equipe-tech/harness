import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { serverStateFile } from '@harness/contracts/server-state'
import { environmentHeader, WorkspaceEnvironment } from '@harness/contracts/workspace-environment'
import { ConfigProvider, Effect, FileSystem, Option, Redacted, Schema, Stream } from 'effect'

import { connect, startPublishedNode } from '../../server/src/environment-node.fixture.ts'
import { run } from '../../server/src/scenario.test-utils.ts'
import { nodeStatus } from './node-monitor.ts'
import { pairSshWorkspace, redeemPairing, SshEndpoint, SshPairing } from './ssh-pairing.ts'

const grant = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...SshEndpoint.fields,
      code: Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^[\w-]{43}$/u))),
    }),
  ),
  { onExcessProperty: 'error' },
)

const nodeInfo = (database: string, ...args: ReadonlyArray<string>) =>
  Effect.promise(async (signal) => {
    const entry = join(import.meta.dir, '../../cli/src/main.ts')

    const child = Bun.spawn(
      [process.execPath, '--no-env-file', '--no-install', entry, 'node-info', ...args],
      {
        env: { HARNESS_DATABASE: database, SSH_CONNECTION: 'test' },
        signal,
        stdout: 'pipe',
        stderr: 'ignore',
      },
    )

    return { output: await child.stdout.text(), exit: await child.exited }
  })

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'pairing-' })
  const database = join(home, 'threads.sqlite')
  const key = crypto.getRandomValues(new Uint8Array(32))
  const { id, state } = yield* startPublishedNode(database, key)
  const url = new URL(state.url)

  const monitor = Effect.fnUntraced(function* (token: Redacted.Redacted<string>) {
    const client = yield* connect({ _tag: 'Paired', expected: id, origin: url.origin, token })
    const status = yield* nodeStatus.pipe(Effect.provideContext(client.context))
    const frame = yield* client.workspace.pipe(Stream.runHead, Effect.map(Option.getOrThrow))

    return {
      activeRuns: status.activeRuns,
      threads: frame.threads.length,
      reconnecting: Boolean(frame.reconnecting),
    }
  })

  const pair = Effect.fnUntraced(function* (...args: ReadonlyArray<string>) {
    const { output, exit } = yield* nodeInfo(database, '--pair', id, ...args)

    if (exit !== 0) {
      return yield* Effect.die(`Pairing failed with exit code ${exit}`)
    }

    return yield* grant(output)
  })

  const legacy = Effect.gen(function* () {
    const { code, socket } = yield* pair()

    const response = yield* Effect.promise((signal) =>
      fetch(new URL('/session', url), {
        method: 'POST',
        unix: socket,
        headers: { origin: url.origin },
        body: Redacted.value(code),
        signal,
      }),
    )

    const environment = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(WorkspaceEnvironment),
    )(response.headers.get(environmentHeader))

    const session = yield* Effect.promise(() => response.text())

    return {
      compatible: environment.id === id && /^\d{13}\.v1\.[\w-]{43}$/u.test(session),
      monitor: yield* monitor(Redacted.make(session)),
    }
  })

  const added = yield* legacy
  const renewed = yield* legacy
  const projects = yield* pair('--node-projects')
  const paired = yield* redeemPairing(projects.socket, url, projects.code)
  const live = yield* monitor(paired.session)
  const old = yield* pair()
  const rejected = yield* Effect.flip(redeemPairing(old.socket, url, old.code))
  const output = join(home, 'pairing.json')
  const config = ConfigProvider.fromEnvRecord({ HARNESS_DATABASE: database })

  yield* pairSshWorkspace(output).pipe(Effect.provide(ConfigProvider.layer(config)))

  const file = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SshPairing))(
    yield* fs.readFileString(output),
  )

  const exported = yield* monitor(file.session)
  const unbound = yield* nodeInfo(database, '--node-projects')
  const socket = join(home, 'server.sock')

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        unix: socket,
        fetch: () => new Response(`${url.origin}/pair#token=${'a'.repeat(43)}`),
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )

  yield* fs.writeFileString(serverStateFile(database), JSON.stringify({ ...state, socket }))

  const outdated = yield* nodeInfo(database, '--pair', id, '--node-projects')

  return { added, renewed, live, exported, rejected: rejected.reason, unbound, outdated }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await run(scenario)
})

test('node-info --pair enrolls and renews an old monitor over HTTP and WebSocket', () => {
  const expected = {
    compatible: true,
    monitor: { activeRuns: 0, threads: 0, reconnecting: false },
  }

  expect(observed.added).toEqual(expected)
  expect(observed.renewed).toEqual(expected)
})

test('node-info and file pairings prove a node session on HTTP and WebSocket without downgrade', () => {
  const expected = { activeRuns: 0, threads: 0, reconnecting: false }

  expect(observed.live).toEqual(expected)
  expect(observed.exported).toEqual(expected)
  expect(observed.rejected).toBe('ServerOutdated')
})

test('node-info refuses project pairing without an ID or a server capability acknowledgment', () => {
  expect(observed.unbound).toEqual({ exit: 22, output: '' })
  expect(observed.outdated).toEqual({ exit: 21, output: '' })
})
