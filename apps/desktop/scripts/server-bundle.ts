import { join } from 'node:path'

const desktop = join(import.meta.dir, '..')
const agentLoop = join(desktop, '../../packages/agent-loop')

export const makeServerBundle = (outdir: string, build: string = crypto.randomUUID()) => {
  const desktopBuild = JSON.stringify(build)

  const bundle = (entry: string, name: string, identifiers = false) =>
    Bun.build({
      entrypoints: [entry],
      target: 'bun',
      define: { HARNESS_BUNDLED: 'true', HARNESS_DESKTOP_BUILD: desktopBuild },
      minify: { syntax: true, whitespace: true, identifiers, keepNames: identifiers },
      naming: name,
      outdir,
    })

  return {
    server: () => bundle(join(desktop, 'src/sidecar.ts'), 'server.js'),
    cellWorker: () => bundle(join(agentLoop, 'src/cell-worker.ts'), 'cell-worker.js', true),
    databaseWorker: () => bundle(join(agentLoop, 'src/database-worker.ts'), 'database-worker.js'),
    quickjs: () =>
      Bun.write(
        join(outdir, 'quickjs.wasm'),
        Bun.file(Bun.resolveSync('quickjs-wasi/quickjs.wasm', agentLoop)),
      ),
  }
}
