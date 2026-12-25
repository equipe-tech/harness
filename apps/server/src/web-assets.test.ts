import { expect, test } from 'bun:test'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import { Headers, HttpServerResponse } from 'effect/http'

import { webAsset, webAssetResponse } from './web-asset.ts'
import { browserAssets } from './web-assets.ts'

const text = (asset?: { readonly body: Uint8Array }) => new TextDecoder().decode(asset?.body)

const load = (directory?: URL) =>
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

test('an installed server sends the compressed copy that its build staged', async () => {
  const web = await mkdtemp(join(tmpdir(), 'harness-staged-assets-'))

  const source = 'start()\n'.repeat(1000)
  const staged = Bun.gzipSync(source, { level: 1 })

  try {
    await Bun.write(join(web, 'main.js'), source)

    await Bun.write(join(web, 'main.js.gz'), staged)

    const { scripts } = await load(Bun.pathToFileURL(`${web}/`))

    const assets = await Effect.runPromise(scripts)

    const script = assets.get('./main.js') ?? webAsset(new Uint8Array(), '')

    const response = HttpServerResponse.toWeb(
      webAssetResponse(script, { headers: Headers.fromInput({ 'accept-encoding': 'gzip' }) }),
    )

    expect(text(script)).toBe(source)
    expect(staged).not.toEqual(Bun.gzipSync(source))
    expect(response.headers.get('content-encoding')).toBe('gzip')

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(staged)

    expect(assets.has('./main.js.gz')).toBe(false)
  } finally {
    await rm(web, { recursive: true, force: true })
  }
})

test('a missing development file reads as absent', async () => {
  const { file } = await load()

  expect(await Effect.runPromise(file('src/removed.css'))).toBeUndefined()

  expect(text(await Effect.runPromise(file('src/tokens.css')))).toContain(':root')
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

    expect(text(scripts.get('./main.js'))).toBe('import "./chunks/old.js"')

    await rename(web, join(home, 'previous'))

    await Bun.write(join(web, 'main.js'), 'import "./chunks/updated.js"')

    await Bun.write(join(web, 'chunks/updated.js'), 'updated()')

    await Bun.write(join(web, 'src/styles.css'), 'body { color: blue }')

    expect(text(scripts.get('./main.js'))).toBe('import "./chunks/old.js"')

    expect(text(scripts.get('./chunks/old.js'))).toBe('start()')

    expect(text(await Effect.runPromise(running.file('src/styles.css')))).toBe(
      'body { color: red }',
    )

    const restarted = await load(directory)

    const updated = await Effect.runPromise(restarted.scripts)

    expect(text(updated.get('./main.js'))).toBe('import "./chunks/updated.js"')

    expect(text(updated.get('./chunks/updated.js'))).toBe('updated()')

    expect(updated.has('./chunks/old.js')).toBe(false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
