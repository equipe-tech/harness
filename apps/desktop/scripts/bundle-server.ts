import { join } from 'node:path'

import { $ } from 'bun'

import { buildBrowserClient, web } from '../../server/src/web-assets.ts'
import { makeServerBundle } from './server-bundle.ts'

const outdir = join(import.meta.dir, '../dist/server')
const client = join(outdir, 'web')
const bundle = makeServerBundle(outdir)

await $`rm -rf ${outdir}`

await bundle.server()

await bundle.cellWorker()

await bundle.databaseWorker()

await bundle.quickjs()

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
