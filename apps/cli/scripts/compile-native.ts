import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { $ } from 'bun'
import { Effect } from 'effect'

import { readVerifiedRipgrepPath } from '../../../packages/tools/src/ripgrep-binary.ts'
import { compileExecutable } from '../../server/scripts/compile-executable.ts'

const cli = join(import.meta.dir, '..')
const output = join(cli, 'dist/native')
const runtime = join(output, 'runtime')
const search = join(runtime, 'rg')

const original = await Effect.runPromise(
  readVerifiedRipgrepPath.pipe(Effect.provide(BunServices.layer)),
)

await $`mkdir -p ${runtime}`

const release =
  await $`git describe --tags --match ${'v[0-9]*.[0-9]*.[0-9]*'} --exclude ${'*[!v0-9.]*'} --exclude ${'*.*.*.*'} --exclude ${'?*v*'} --always --dirty`
    .cwd(cli)
    .quiet()
    .nothrow()

const version =
  release.exitCode === 0
    ? release
        .text()
        .trim()
        .replace(/^(?!v)/, '0.0.0-g')
        .replace(/^v/, '')
    : undefined

if (version === undefined) {
  process.stderr.write(`No version for this build. ${release.stderr.toString()}`)
}

await compileExecutable(
  join(cli, 'src/main.ts'),
  join(output, 'harness'),
  version === undefined ? {} : { HARNESS_VERSION: JSON.stringify(version) },
)

await $`cp ${original} ${search}`

await $`chmod 755 ${search}`
