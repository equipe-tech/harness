import { join } from 'node:path'

import { writeBrowserClient } from './browser-client.ts'

const root = join(import.meta.dir, '../../..')
const server = join(root, 'apps/server')
const agent = join(root, 'packages/agent-loop')
const client = join(server, 'dist/web')

export const compileExecutable = async (
  entry: string,
  outfile: string,
  define: Record<string, string> = {},
) => {
  await Bun.$`rm -rf ${client}`

  await writeBrowserClient(client)

  await Bun.build({
    root,
    entrypoints: [entry, join(agent, 'src/database-worker.ts'), join(agent, 'src/cell-worker.ts')],
    target: 'bun',
    define,
    compile: {
      aot: true,
      outfile,
      assets: [
        client,
        join(server, 'assets/preview-quote.png'),
        join(agent, 'node_modules/quickjs-wasi/quickjs.wasm'),
      ],
    },
  })
}
