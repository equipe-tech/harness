import { beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { Schema } from 'effect'

import { nodeRequest, readNodeEvent } from './node-pipe.ts'
import { desktopMessages, desktopPath } from './packaged-runtime.ts'
import { published } from './published-state.fixture.ts'

const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      owned: Schema.Boolean,
      socket: Schema.String,
      link: Schema.String,
      error: Schema.optionalKey(Schema.String),
    }),
  ),
)

const start = async (
  home: string,
  database: string,
  processes: AsyncDisposableStack,
  entry = 'sidecar.ts',
) => {
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, entry)], {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      HARNESS_DATABASE: database,
      HARNESS_PORT: '0',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  })

  processes.defer(async () => {
    if (child.exitCode === null) {
      child.kill()

      await child.exited
    }
  })

  const replies = desktopMessages(child.stdout, 'desktop:')

  await replies.next()

  const exchange = async (action: string) => {
    await child.stdin.write(`${action}\n`)

    await child.stdin.flush()

    const reply = await replies.next()

    if (reply.done) {
      throw new Error('Sidecar closed before its reply')
    }

    return reply.value
  }

  return {
    async list() {
      const document = crypto.randomUUID()
      const key = crypto.randomUUID()

      const reply = await exchange(nodeRequest(document, { _tag: 'List', key }))

      const event = readNodeEvent(reply, document)

      return event?._tag === 'Listed' && event.key === key ? event.ids : undefined
    },
    request: async (action = 'connect') => readReply(await exchange(action)),
    async close() {
      await child.stdin.end()

      return child.exited
    },
  }
}

const lifetime = async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-')))

  const database = join(home, 'threads.sqlite')
  const state = `${database}.server.json`

  try {
    await using processes = new AsyncDisposableStack()

    const primary = await start(home, database, processes)

    const nodes = await primary.list()

    const beforeConnect = existsSync(state)

    const owned = (await primary.request()).owned

    const secondary = await start(home, database, processes)

    const secondaryOwned = (await secondary.request()).owned

    const detached = await secondary.close()

    const stillServing = existsSync(state)

    const stopped = await primary.close()

    return {
      nodes,
      beforeConnect,
      owned,
      secondaryOwned,
      detached,
      stillServing,
      stopped,
      published: existsSync(state),
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

let observed: Awaited<ReturnType<typeof lifetime>>

beforeAll(async () => {
  observed = await lifetime()
})

test('closing the desktop pipe releases only the server that it started', () => {
  expect(observed).toEqual({
    nodes: [],
    beforeConnect: false,
    owned: true,
    secondaryOwned: false,
    detached: 0,
    stillServing: true,
    stopped: 0,
    published: false,
  })
})

test('a GUI launch finds user and Homebrew CLIs after inherited commands, never in the checkout', () => {
  expect(desktopPath('/custom/bin::.:/usr/bin:/bin', '/Users/dev', 'darwin')).toBe(
    '/custom/bin:/usr/bin:/bin:/Users/dev/.local/bin:/opt/homebrew/bin:/usr/local/bin',
  )

  expect(desktopPath(undefined, '/home/dev', 'linux')).toBe(
    '/usr/bin:/bin:/home/dev/.local/bin:/usr/local/bin',
  )

  expect(desktopPath('bin::.:../scripts', '/home/dev', 'linux')).toBe(
    '/usr/bin:/bin:/home/dev/.local/bin:/usr/local/bin',
  )
})

const failedHandoff = async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-')))

  const database = join(home, 'threads.sqlite')

  try {
    await using processes = new AsyncDisposableStack()

    const desktop = await start(home, database, processes, 'unavailable-manager.fixture.ts')

    const initial = await desktop.request()

    const unavailable = await desktop.request('install')

    const recovered = await desktop.request('install')

    const link = new URL(recovered.link)

    const response = await fetch(new URL('/session', link), {
      unix: recovered.socket,
      method: 'POST',
      headers: { Origin: link.origin },
      body: link.hash.slice('#token='.length),
    })

    return {
      initial: initial.socket,
      unavailable,
      recovered,
      previousSocket: existsSync(initial.socket),
      status: response.status,
      paired: (await response.text()) !== '',
      stopped: await desktop.close(),
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

let handoff: Awaited<ReturnType<typeof failedHandoff>>

beforeAll(async () => {
  handoff = await failedHandoff()
})

test('a failed manager preflight keeps the original desktop socket', () => {
  expect(handoff.unavailable.socket).toBe(handoff.initial)
  expect(handoff.unavailable.error).toContain('Cannot reach the user service manager')
})

test('a failed service start returns a fresh working desktop pairing and the error', () => {
  expect(handoff.recovered.error).toContain('exit 71')
  expect(handoff.recovered.owned).toBe(true)
  expect(handoff.recovered.socket).not.toBe(handoff.initial)
  expect(handoff.previousSocket).toBe(false)
  expect(handoff.status).toBe(200)
  expect(handoff.paired).toBe(true)
  expect(handoff.stopped).toBe(0)
})

const launchWith = async (args: (alias: string) => ReadonlyArray<string>) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-')))

  const state = join(home, 'threads.sqlite.server.json')

  const alias = join(home, 'alias')

  await mkdir(join(home, 'test'))

  await symlink(dirname(process.execPath), alias)

  try {
    await using processes = new AsyncDisposableStack()

    const child = Bun.spawn(
      [process.execPath, '--no-env-file', join(import.meta.dir, 'sidecar.ts'), ...args(alias)],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          HARNESS_DATABASE: join(home, 'threads.sqlite'),
          HARNESS_PORT: '0',
        },
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        timeout: 30_000,
        killSignal: 'SIGKILL',
      },
    )

    processes.defer(async () => {
      child.kill('SIGKILL')

      await child.exited
    })

    const served = await published(state, child)

    child.kill('SIGTERM')

    const code = await child.exited

    return { served, failed: !served && code !== 0 }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

let launches: Record<
  'registered' | 'aliased' | 'unrelated' | 'otherScript' | 'otherInstallation',
  Awaited<ReturnType<typeof launchWith>>
>

beforeAll(async () => {
  const bun = ['--no-env-file', '--no-install']
  const quiet = ['server', '--quiet']

  const installation = dirname(process.execPath)

  const [registered, aliased, unrelated, otherScript, otherInstallation] = await Promise.all([
    launchWith(() => [...bun, `${installation}/server/server.js`, ...quiet]),
    launchWith((alias) => [...bun, `${alias}/server/server.js`, ...quiet]),
    launchWith(() => ['test']),
    launchWith(() => [...bun, `${installation}/server/worker.js`, ...quiet]),
    launchWith(() => [...bun, `${import.meta.dir}/server/server.js`, ...quiet]),
  ])

  launches = { registered, aliased, unrelated, otherScript, otherInstallation }
})

test('the server still starts from the command that earlier desktop versions registered', () => {
  expect(launches.registered).toEqual({ served: true, failed: false })
  expect(launches.aliased).toEqual({ served: true, failed: false })
})

test('the server refuses a Bun command that reaches it through the previous runtime path', () => {
  expect(launches.unrelated).toEqual({ served: false, failed: true })
  expect(launches.otherScript).toEqual({ served: false, failed: true })
  expect(launches.otherInstallation).toEqual({ served: false, failed: true })
})
