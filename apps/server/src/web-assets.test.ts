import { expect, test } from 'bun:test'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'

import { browserAssets } from './web-assets.ts'

test('a running service keeps one complete web build when an update replaces the app', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-assets-'))

  const web = join(home, 'web')
  const directory = Bun.pathToFileURL(`${web}/`)

  try {
    await Bun.write(join(web, 'main.js'), 'import "./chunks/old.js"')

    await Bun.write(join(web, 'chunks/old.js'), 'start()')

    await Bun.write(join(web, 'src/styles.css'), 'body { color: red }')

    const running = await Effect.runPromise(browserAssets(directory))

    const scripts = await Effect.runPromise(running.scripts)

    expect(await scripts.get('./main.js')?.text()).toBe('import "./chunks/old.js"')

    await rename(web, join(home, 'previous'))

    await Bun.write(join(web, 'main.js'), 'import "./chunks/updated.js"')

    await Bun.write(join(web, 'chunks/updated.js'), 'updated()')

    await Bun.write(join(web, 'src/styles.css'), 'body { color: blue }')

    expect(await scripts.get('./main.js')?.text()).toBe('import "./chunks/old.js"')

    expect(await scripts.get('./chunks/old.js')?.text()).toBe('start()')

    expect(await running.file('src/styles.css')?.text()).toBe('body { color: red }')

    const restarted = await Effect.runPromise(browserAssets(directory))

    const updated = await Effect.runPromise(restarted.scripts)

    expect(await updated.get('./main.js')?.text()).toBe('import "./chunks/updated.js"')

    expect(await updated.get('./chunks/updated.js')?.text()).toBe('updated()')

    expect(updated.has('./chunks/old.js')).toBe(false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
