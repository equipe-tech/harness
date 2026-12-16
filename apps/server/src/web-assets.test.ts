import { expect, test } from 'bun:test'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { browserAssets } from './web-assets.ts'

const load = (directory: URL) =>
  Effect.runPromise(browserAssets(directory).pipe(Effect.provide(BunFileSystem.layer)))

test('the server rejects an installation replaced between asset reads', async () => {
  const captured = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped()
    const web = join(home, 'web')
    const next = join(home, 'next')

    for (const directory of [web, next]) {
      yield* fs.makeDirectory(directory)

      yield* fs.writeFileString(join(directory, 'main.js'), directory)

      yield* fs.writeFileString(join(directory, 'index.html'), directory)
    }

    let replaced = false

    return yield* browserAssets(Bun.pathToFileURL(`${web}/`)).pipe(
      Effect.updateService(FileSystem.FileSystem, (files) => ({
        ...files,
        readFile: (path) =>
          Effect.gen(function* () {
            const bytes = yield* files.readFile(path)

            if (!replaced) {
              replaced = true

              yield* files.rename(web, join(home, 'previous'))

              yield* files.rename(next, web)
            }

            return bytes
          }),
      })),
      Effect.flip,
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(captured._tag).toBe('WebAssetsChanged')
})

test('a running service keeps one complete web build when an update replaces the app', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-assets-'))

  const web = join(home, 'web')
  const directory = Bun.pathToFileURL(`${web}/`)

  try {
    await Bun.write(join(web, 'main.js'), 'import "./chunks/old.js"')

    await Bun.write(join(web, 'chunks/old.js'), 'start()')

    await Bun.write(join(web, 'src/styles.css'), 'body { color: red }')

    const running = await load(directory)

    const scripts = await Effect.runPromise(running.scripts)

    expect(await scripts.get('./main.js')?.text()).toBe('import "./chunks/old.js"')

    await rename(web, join(home, 'previous'))

    await Bun.write(join(web, 'main.js'), 'import "./chunks/updated.js"')

    await Bun.write(join(web, 'chunks/updated.js'), 'updated()')

    await Bun.write(join(web, 'src/styles.css'), 'body { color: blue }')

    expect(await scripts.get('./main.js')?.text()).toBe('import "./chunks/old.js"')

    expect(await scripts.get('./chunks/old.js')?.text()).toBe('start()')

    expect(await running.file('src/styles.css')?.text()).toBe('body { color: red }')

    const restarted = await load(directory)

    const updated = await Effect.runPromise(restarted.scripts)

    expect(await updated.get('./main.js')?.text()).toBe('import "./chunks/updated.js"')

    expect(await updated.get('./chunks/updated.js')?.text()).toBe('updated()')

    expect(updated.has('./chunks/old.js')).toBe(false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
