import { join } from 'node:path'

import { writeBrowserClient } from './browser-client.ts'

const root = join(import.meta.dir, '../../..')
const server = join(root, 'apps/server')
const agent = join(root, 'packages/agent-loop')

export const compileExecutable = async (
  entry: string,
  outfile: string,
  define: Record<string, string> = {},
) => {
  const staging = `web-${crypto.randomUUID()}`
  const client = join(server, 'dist', staging)

  try {
    await writeBrowserClient(client)

    await Bun.build({
      root,
      entrypoints: [
        entry,
        join(agent, 'src/database-worker.ts'),
        join(agent, 'src/cell-worker.ts'),
      ],
      target: 'bun',
      define: { ...define, HARNESS_BROWSER_CLIENT: JSON.stringify(`../dist/${staging}/`) },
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
  } finally {
    await Bun.$`rm -rf ${client}`
  }
}
