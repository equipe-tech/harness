import { homedir } from 'node:os'
import { join } from 'node:path'

import { $ } from 'bun'
import { Effect, Schema } from 'effect'

import {
  ThreadCatalog,
  threadCatalogLayer,
} from '../../../packages/thread-runtime/src/thread-runtime.ts'

const out = join(import.meta.dir, '../dist/out')
const suffix = process.arch === 'arm64' ? '-arm64' : ''
const mac = process.platform === 'darwin'

const base = mac
  ? join(out, `mac${suffix}`, 'Harness.app/Contents')
  : join(out, `linux${suffix}-unpacked`)

const executable = mac ? 'MacOS/Harness' : 'harness-desktop'
const resources = join(base, mac ? 'Resources' : 'resources')

const flags = mac
  ? ['--disable-gpu', '--use-mock-keychain', '--disable-backgrounding-occluded-windows']
  : []

Schema.decodeUnknownSync(
  Schema.Struct({
    provider: Schema.Literal('github'),
    owner: Schema.Literal('equipe-tech'),
    repo: Schema.Literal('harness'),
  }),
)(Bun.YAML.parse(await Bun.file(join(resources, 'app-update.yml')).text()))

const runtime = join(resources, 'runtime')
const search = join(runtime, 'rg')

const checksum = new Bun.CryptoHasher('sha256').update(await Bun.file(search).bytes()).digest('hex')

const server = Buffer.from(await Bun.file(join(resources, 'harness-server')).arrayBuffer())

if (!server.includes(checksum)) {
  throw new Error('Packaged search executable does not match the server checksum.')
}

await $`${join(runtime, 'search', 'rg')} --version`.quiet()

const home = join(homedir(), `.harness-smoke-${crypto.randomUUID()}`)
const database = join(home, 'threads.sqlite')

const checkWorkspace = async (thread: boolean) => {
  const child = Bun.spawn([join(base, executable), ...flags], {
    cwd: home,
    env: {
      ...Bun.env,
      HOME: home,
      HARNESS_DATABASE: database,
      HARNESS_PORT: '0',
      HARNESS_DESKTOP_SMOKE: '1',
      HARNESS_SMOKE_THREAD: thread ? '1' : '0',
      HARNESS_SMOKE_VERSION: Schema.decodeUnknownSync(Schema.NonEmptyString)(Bun.argv[2]),
    },
    stdout: 'inherit',
    stderr: 'inherit',
    timeout: 90_000,
    killSignal: 'SIGKILL',
  })

  const code = await child.exited

  const created = await Bun.file(database).exists()

  const published = await Bun.file(`${database}.server.json`).exists()

  if (code !== 0 || !created || published) {
    throw new Error(
      `Packaged workspace failed: exit=${code}, database=${created}, server=${published}`,
    )
  }
}

const checkRegisteredService = async () => {
  const registered = join(home, 'registered.sqlite')

  const child = Bun.spawn(
    [
      join(runtime, 'bun'),
      '--no-env-file',
      '--no-install',
      join(resources, 'server/server.js'),
      'server',
      '--quiet',
    ],
    {
      cwd: home,
      env: { ...Bun.env, HOME: home, HARNESS_DATABASE: registered, HARNESS_PORT: '0' },
      stdout: 'inherit',
      stderr: 'inherit',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    },
  )

  const state = Bun.file(`${registered}.server.json`)

  while (child.exitCode === null && child.signalCode === null && !(await state.exists())) {
    await Bun.sleep(50)
  }

  const published = await state.exists()

  child.kill('SIGTERM')

  const code = await child.exited

  if (!published || ![0, 130, 143].includes(code)) {
    throw new Error(
      `A service registered by an earlier version failed: exit=${code}, server=${published}`,
    )
  }
}

await $`mkdir ${home}`

await $`chmod 700 ${home}`

try {
  await checkRegisteredService()

  await checkWorkspace(false)

  if (mac) {
    await Effect.runPromise(
      Effect.flatMap(ThreadCatalog, (catalog) =>
        catalog.create({
          cwd: home,
          systemPrompt: '',
          model: 'gpt-6.2-sol',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database))),
    )

    await checkWorkspace(true)
  }
} finally {
  await $`rm -rf ${home}`
}
