import { join } from 'node:path'

const agentLoop = join(import.meta.dir, '../../../packages/agent-loop')

export const makeServerBundle = (outdir: string) => {
  const bundle = (entry: string, name: string, identifiers = false) =>
    Bun.build({
      entrypoints: [entry],
      target: 'bun',
      minify: { syntax: true, whitespace: true, identifiers, keepNames: identifiers },
      naming: name,
      outdir,
    })

  return {
    cellWorker: () => bundle(join(agentLoop, 'src/cell-worker.ts'), 'cell-worker.js', true),
    databaseWorker: () => bundle(join(agentLoop, 'src/database-worker.ts'), 'database-worker.js'),
    quickjs: () =>
      Bun.write(
        join(outdir, 'quickjs.wasm'),
        Bun.file(Bun.resolveSync('quickjs-wasi/quickjs.wasm', agentLoop)),
      ),
  }
}
