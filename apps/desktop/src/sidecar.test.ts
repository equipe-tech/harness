import { beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Schema } from 'effect'

import { desktopMessages, desktopPath } from './packaged-runtime.ts'

const readOwnership = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ owned: Schema.Boolean })),
)

const start = async (home: string, database: string, processes: AsyncDisposableStack) => {
  const child = Bun.spawn(
    [process.execPath, '--no-env-file', join(import.meta.dir, 'sidecar.ts')],
    {
      env: {
        ...process.env,
        HOME: home,
        HARNESS_DATABASE: database,
        HARNESS_PORT: '0',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    },
  )

  processes.defer(async () => {
    if (child.exitCode === null) {
      child.kill()

      await child.exited
    }
  })

  const replies = desktopMessages(child.stdout, 'desktop:')

  await replies.next()

  return {
    async connect() {
      await child.stdin.write('connect\n')

      await child.stdin.flush()

      return readOwnership((await replies.next()).value).owned
    },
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

    const beforeConnect = existsSync(state)

    const owned = await primary.connect()

    const secondary = await start(home, database, processes)

    const secondaryOwned = await secondary.connect()

    const detached = await secondary.close()

    const stillServing = existsSync(state)

    const stopped = await primary.close()

    return {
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
