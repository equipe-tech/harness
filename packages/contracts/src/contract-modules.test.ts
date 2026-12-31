import { beforeAll, expect, test } from 'bun:test'

import { Effect } from 'effect'

import manifest from '../package.json'

const load = (path: string) =>
  Effect.promise(async (signal) => {
    const child = Bun.spawn([process.execPath, '--eval', 'await import(Bun.argv[1])', path], {
      cwd: import.meta.dir,
      stderr: 'inherit',
      signal,
    })

    return { path, code: await child.exited }
  })

const modules = Object.keys(manifest.exports).map((path) => manifest.name + path.slice(1))
const imports = Effect.forEach(modules, load, { concurrency: 4 })
let results: Effect.Success<typeof imports>

beforeAll(async () => {
  results = await imports.pipe(Effect.timeout('30 seconds'), Effect.runPromise)
}, 40_000)

test('each contract module loads first in a fresh process', () => {
  expect(results.filter(({ code }) => code !== 0)).toEqual([])
})
