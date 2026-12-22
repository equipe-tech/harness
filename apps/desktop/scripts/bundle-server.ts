import { join } from 'node:path'

import { $ } from 'bun'

import { makeServerBundle } from './server-bundle.ts'

const outdir = join(import.meta.dir, '../dist/server')
const bundle = makeServerBundle(outdir)

await $`rm -rf ${outdir}`

await bundle.cellWorker()

await bundle.databaseWorker()

await bundle.quickjs()
