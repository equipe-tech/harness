import { beforeAll, expect, test } from 'bun:test'
import { existsSync, watch } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { $ } from 'bun'
import { Schema } from 'effect'

import { desktopMessages } from './packaged-runtime.ts'

const readOffer = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ owned: Schema.Boolean, upgrade: Schema.Boolean })),
)

const registerEarlierService = async (home: string, database: string, pid: number) => {
  const id = new Bun.CryptoHasher('sha256').update(database).digest('hex')
  const bun = `${home}/resources/runtime/bun`
  const script = `${home}/resources/server/server.js`
  const args = [bun, '--no-env-file', '--no-install', script, 'server', '--quiet']

  if (process.platform === 'darwin') {
    const directory = join(home, 'Library', 'LaunchAgents')

    await mkdir(directory, { recursive: true })

    await Bun.write(
      join(directory, `com.equipetech.harness.${id}.plist`),
      `<key>ProgramArguments</key>\n<array>${args.map((arg) => `<string>${arg}</string>`).join('')}</array>\n`,
    )

    await Bun.write(
      join(home, 'launchctl'),
      `\tprogram = ${bun}\n\targuments = {\n${args.map((arg) => `\t\t${arg}\n`).join('')}\t}\n\tpid = ${pid}\n`,
    )

    return
  }

  const directory = join(home, '.config', 'systemd', 'user')

  await mkdir(directory, { recursive: true })

  await Bun.write(
    join(directory, `harness-${id}.service`),
    `[Service]\nExecStart=:${args.map((arg) => `"${arg}"`).join(' ')}\n`,
  )

  await Bun.write(join(home, 'systemctl'), `${pid}\n`)

  await Bun.write(join(home, 'busctl'), JSON.stringify({ data: [[bun, args, false]] }))
}

const offerAfterUpdate = async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-')))

  const database = join(home, 'threads.sqlite')
  const state = `${database}.server.json`
  const desktop = join(home, 'resources', 'harness-server')

  const options = {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      HARNESS_DATABASE: database,
      HARNESS_PORT: '0',
    },
    timeout: 30_000,
    killSignal: 'SIGKILL',
  } as const

  try {
    await using processes = new AsyncDisposableStack()

    await Bun.build({
      entrypoints: [join(import.meta.dir, 'reported-service.fixture.ts')],
      target: 'bun',
      define: { HARNESS_DESKTOP_BUILD: JSON.stringify('updated-build') },
      compile: { outfile: desktop },
    })

    const service = Bun.spawn(
      [process.execPath, '--no-env-file', join(import.meta.dir, 'sidecar.ts'), 'server', '--quiet'],
      { ...options, stdin: 'ignore', stdout: 'ignore' },
    )

    processes.defer(async () => {
      service.kill()

      await service.exited
    })

    const published = Promise.withResolvers<void>()

    const check = () => {
      if (existsSync(state)) {
        published.resolve()
      }
    }

    const watcher = watch(home, check)

    processes.defer(() => watcher.close())

    check()

    await Promise.race([published.promise, service.exited])

    await registerEarlierService(home, database, service.pid)

    await $`chmod -R go-w ${home}`

    const updated = Bun.spawn([desktop], { ...options, stdin: 'pipe', stdout: 'pipe' })

    processes.defer(async () => {
      updated.kill()

      await updated.exited
    })

    const replies = desktopMessages(updated.stdout, 'desktop:')

    await replies.next()

    await updated.stdin.write('connect\n')

    await updated.stdin.flush()

    return readOffer((await replies.next()).value)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

let offer: Awaited<ReturnType<typeof offerAfterUpdate>>

beforeAll(async () => {
  offer = await offerAfterUpdate()
})

test('the compiled desktop offers to restart a service that an earlier version registered', () => {
  expect(offer).toEqual({ owned: false, upgrade: true })
})
