import { join } from 'node:path'

import { $ } from 'bun'

import { writeBrowserClient } from '../../server/scripts/browser-client.ts'
import { makeServerBundle } from './server-bundle.ts'

const outdir = join(import.meta.dir, '../dist/server')
const client = join(outdir, 'web')
const bundle = makeServerBundle(outdir)

await $`rm -rf ${outdir}`

await bundle.server()

await bundle.cellWorker()

await bundle.databaseWorker()

await bundle.quickjs()

await writeBrowserClient(client)
