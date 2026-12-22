import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { $ } from 'bun'
import { Effect, Schema } from 'effect'
import type { Configuration } from 'electron-builder'

import { verifiedRipgrep } from '../../../packages/tools/src/ripgrep-binary.ts'
import { compileExecutable } from '../../server/scripts/compile-executable.ts'
import manifest from '../package.json'

const desktop = join(import.meta.dir, '..')
const dist = join(desktop, 'dist')
const project = join(dist, 'app')
const runtime = join(dist, 'runtime')
const server = join(dist, 'harness-server')
const out = join(dist, 'out')
const mac = process.platform === 'darwin'

if (!mac && process.platform !== 'linux') {
  throw new Error('Desktop packaging requires macOS or Linux.')
}

const [version, arch, mode] = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.String.check(Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)),
    Schema.Literals(['arm64', 'x64']),
    Schema.Literals(['signed', 'unsigned', 'dir']),
  ]),
)(Bun.argv.slice(2))

if (arch !== process.arch) {
  throw new Error('Use a native runner for the desktop runtime.')
}

const signed = mac && mode === 'signed'

const required = (name: string) => {
  const value = Bun.env[name]

  if (!value) {
    throw new Error(`Missing ${name}`)
  }

  return value
}

const config: Configuration = {
  appId: 'tech.equipe.harness',
  productName: 'Harness',
  icon: join(desktop, 'assets/icon.png'),
  electronVersion: manifest.devDependencies.electron,
  directories: { output: out },
  npmRebuild: false,
  compression: 'normal',
  files: ['main.js', 'preload.cjs'],
  extraResources: [
    { from: server, to: 'harness-server' },
    { from: join(dist, 'server'), to: 'server' },
    { from: runtime, to: 'runtime' },
  ],
  publish: { provider: 'github', owner: 'equipe-tech', repo: 'harness' },
  forceCodeSigning: signed,
  mac: {
    icon: join(desktop, 'assets/Harness.icon'),
    target: ['dmg', 'zip'],
    artifactName: `Harness-macos-${arch}.\${ext}`,
    category: 'public.app-category.developer-tools',
    notarize: signed,
    signIgnore: ['/runtime/rg$', '/runtime/search/rg$'],
    ...(!signed && { identity: '-', hardenedRuntime: false }),
  },
  linux: {
    target: ['AppImage', 'deb'],
    category: 'Development',
    artifactName: `Harness-linux-${arch}.\${ext}`,
    executableName: 'harness-desktop',
  },
}

const hash = async (file: string) =>
  new Bun.CryptoHasher('sha256').update(await Bun.file(file).bytes()).digest('hex')

const stageSearch = async () => {
  const { bytes } = await Effect.runPromise(verifiedRipgrep.pipe(Effect.provide(BunServices.layer)))

  const copy = join(runtime, 'rg')

  await Bun.write(copy, bytes)

  await $`chmod 755 ${copy}`

  if (signed) {
    const identity = required('MAC_SIGN_IDENTITY')

    for (const name of ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) {
      required(name)
    }

    await $`codesign --force --timestamp --options runtime --sign ${identity} ${copy}`
  }

  return hash(copy)
}

await $`rm -rf ${out} ${project} ${runtime} ${server}`

await $`mkdir -p ${project} ${join(runtime, 'search')}`

await $`ln -s ../harness-server ${join(runtime, 'bun')}`

await $`ln -s ../rg ${join(runtime, 'search', 'rg')}`

await compileExecutable(join(desktop, 'src/sidecar.ts'), server, {
  HARNESS_DESKTOP_BUILD: JSON.stringify(crypto.randomUUID()),
  HARNESS_RIPGREP_CHECKSUM: JSON.stringify(await stageSearch()),
})

await Bun.write(join(project, 'main.js'), Bun.file(join(dist, 'main.js')))

await Bun.write(join(project, 'preload.cjs'), Bun.file(join(dist, 'preload.cjs')))

await Bun.write(
  join(project, 'package.json'),
  JSON.stringify({
    name: 'harness-desktop',
    description: 'Run coding agents on your desktop.',
    author: { name: 'Equipe Tech', email: 'equipe-tech@users.noreply.github.com' },
    homepage: 'https://github.com/equipe-tech/harness',
    version,
    type: 'module',
    main: 'main.js',
    build: config,
  }),
)

const cli = Bun.resolveSync('electron-builder/cli.js', desktop)
const target = mode === 'dir' ? ['--dir'] : []

await $`node ${cli} --publish never --${arch} ${target}`.cwd(project)
