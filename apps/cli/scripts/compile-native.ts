import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { $ } from 'bun'
import { Effect } from 'effect'

import { readVerifiedRipgrepPath } from '../../../packages/tools/src/ripgrep-binary.ts'
import { writeBrowserClient } from '../../server/scripts/browser-client.ts'

const root = join(import.meta.dir, '../../..')
const cli = join(root, 'apps/cli')
const server = join(root, 'apps/server')
const agent = join(root, 'packages/agent-loop')
const client = join(server, 'dist/web')
const output = join(cli, 'dist/native')
const runtime = join(output, 'runtime')
const search = join(runtime, 'rg')
const executable = join(output, 'harness')

const original = await Effect.runPromise(
  readVerifiedRipgrepPath.pipe(Effect.provide(BunServices.layer)),
)

await $`rm -rf ${client}`

await writeBrowserClient(client)

await $`mkdir -p ${runtime}`

await Bun.build({
  root,
  entrypoints: [
    join(cli, 'src/main.ts'),
    join(agent, 'src/database-worker.ts'),
    join(agent, 'src/cell-worker.ts'),
  ],
  target: 'bun',
  compile: {
    aot: true,
    outfile: executable,
    assets: [
      client,
      join(server, 'assets/preview-quote.png'),
      join(agent, 'node_modules/quickjs-wasi/quickjs.wasm'),
    ],
  },
})

await $`cp ${original} ${search}`

await $`chmod 755 ${search}`
