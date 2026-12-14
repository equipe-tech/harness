import { homedir } from 'node:os'
import { join } from 'node:path'

import { $ } from 'bun'
import { Schema } from 'effect'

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

if (!(await Bun.file(join(resources, 'server/server.js')).text()).includes(checksum)) {
  throw new Error('Packaged search executable does not match the server checksum.')
}

await $`${search} --version`.quiet()

await $`${join(runtime, 'bun')} --revision`.quiet()

const home = join(homedir(), `.harness-smoke-${crypto.randomUUID()}`)
const database = join(home, 'threads.sqlite')

await $`mkdir ${home}`

await $`chmod 700 ${home}`

try {
  const child = Bun.spawn([join(base, executable), ...flags], {
    cwd: home,
    env: {
      ...Bun.env,
      HOME: home,
      HARNESS_DATABASE: database,
      HARNESS_PORT: '0',
      HARNESS_DESKTOP_SMOKE: '1',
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
} finally {
  await $`rm -rf ${home}`
}
