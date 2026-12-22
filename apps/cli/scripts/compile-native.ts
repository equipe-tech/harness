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

await compileExecutable(join(cli, 'src/main.ts'), join(output, 'harness'))

await $`cp ${original} ${search}`

await $`chmod 755 ${search}`
