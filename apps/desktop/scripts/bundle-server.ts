import { join } from 'node:path'

import { $ } from 'bun'

import { buildBrowserClient, web } from '../../server/src/web-assets.ts'

const desktop = join(import.meta.dir, '..')
const agentLoop = join(desktop, '../../packages/agent-loop')
const outdir = join(desktop, 'dist/server')
const client = join(outdir, 'web')
const wasm = Bun.resolveSync('quickjs-wasi/quickjs.wasm', agentLoop)

const desktopBuild = JSON.stringify(crypto.randomUUID())

const bundle = (entry: string, name: string, identifiers = false) =>
  Bun.build({
    entrypoints: [entry],
    target: 'bun',
    define: { HARNESS_BUNDLED: 'true', HARNESS_DESKTOP_BUILD: desktopBuild },
    minify: { syntax: true, whitespace: true, identifiers, keepNames: identifiers },
    naming: name,
    outdir,
  })

await $`rm -rf ${outdir}`

await bundle(join(desktop, 'src/sidecar.ts'), 'server.js')

await bundle(join(agentLoop, 'src/cell-worker.ts'), 'cell-worker.js', true)

await bundle(join(agentLoop, 'src/database-worker.ts'), 'database-worker.js')

await Bun.write(join(outdir, 'quickjs.wasm'), Bun.file(wasm))

await buildBrowserClient({ outdir: client })

for (const path of [
  'index.html',
  'locked.html',
  'pair.html',
  'src/styles.css',
  'src/math.css',
  'src/mermaid.css',
  'src/message-file.css',
  'src/tokens.css',
  'assets/geist.woff2',
  'assets/geist-mono.woff2',
  'assets/OFL-Geist.txt',
  'assets/grain.svg',
  'assets/favicon.svg',
]) {
  await Bun.write(join(client, path), Bun.file(new URL(path, web)))
}
