import { Data, Effect, FileSystem, Option } from 'effect'

import { webAsset } from './web-asset.ts'
import type { WebAsset } from './web-asset.ts'

declare const HARNESS_BROWSER_CLIENT: string

export const web = new URL('../../web/', import.meta.url)

export const staticAssets = [
  'src/tokens.css',
  'src/styles.css',
  'src/control-tooltip.css',
  'src/sidebar-drag.css',
  'src/sidebar-channel.css',
  'src/sidebar-selection.css',
  'src/bulk-threads.css',
  'src/group-looks.css',
  'src/inbox.css',
  'src/lifecycle-views.css',
  'src/thread-preview.css',
  'src/lifecycle-actions.css',
  'src/mermaid.css',
  'src/zoom-viewer.css',
  'src/math.css',
  'src/pull-request.css',
  'src/message-file.css',
  'src/visuals.css',
  'src/palette.css',
  'src/room-panel.css',
  'src/board-panel.css',
  'src/room-members.css',
  'src/room-composer.css',
  'src/room-log.css',
  'src/visual-page.css',
  'src/terminal.css',
  'assets/geist.woff2',
  'assets/geist-mono.woff2',
  'assets/symbols-nerd-font-mono.woff2',
  'assets/grain.svg',
  'assets/dither.svg',
  'assets/favicon.svg',
]

export const browserEntries = ['main', 'dither-worker', 'highlight-worker', 'visual-page'] as const

type BrowserEntry = (typeof browserEntries)[number]

const browserBundle = (entry: BrowserEntry, options: Pick<Bun.BuildConfig, 'outdir'>) =>
  Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL(`src/${entry}.ts`, web))],
    target: 'browser',
    splitting: entry === 'main',
    format: entry === 'visual-page' ? 'iife' : 'esm',
    naming: { chunk: 'chunks/[hash].[ext]', asset: 'chunks/[hash].[ext]' },
    minify: true,
    ...options,
  })

export const buildBrowserClient = (options: Pick<Bun.BuildConfig, 'outdir'> = {}) =>
  Promise.all(browserEntries.map((entry) => browserBundle(entry, options)))

const developmentScripts = Effect.promise(async () => {
  const bundles = await buildBrowserClient()

  return new Map(
    await Promise.all(
      bundles
        .flatMap(({ outputs }) => outputs)
        .map(
          async (file) =>
            [file.path, webAsset(new Uint8Array(await file.arrayBuffer()), file.type)] as const,
        ),
    ),
  )
})

const developmentFiles = (fs: FileSystem.FileSystem) => {
  const served = new Map<string, WebAsset>()

  return (path: string) =>
    Effect.gen(function* () {
      const file = Bun.fileURLToPath(new URL(path, web))
      const current = webAsset(new Uint8Array(yield* fs.readFile(file)), Bun.file(file).type)
      const previous = served.get(path)

      if (previous?.digest() === current.digest()) {
        return previous
      }

      served.set(path, current)

      return current
    }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === 'NotFound',
        () => Effect.undefined,
      ),
      Effect.orDie,
    )
}

export const compressedSuffix = '.gz'

class WebAssetsChanged extends Data.TaggedError('WebAssetsChanged') {}

const packagedClient =
  typeof HARNESS_BROWSER_CLIENT === 'string'
    ? new URL(HARNESS_BROWSER_CLIENT, import.meta.url)
    : undefined

export const browserAssets = (directory = packagedClient) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!directory) {
      return {
        scripts: yield* Effect.cached(developmentScripts),
        file: developmentFiles(fs),
      }
    }

    const root = Bun.fileURLToPath(directory)
    const assets = new Map<string, WebAsset>()
    const before = yield* fs.stat(root)

    const paths = yield* Effect.try({
      try: () => new Set(new Bun.Glob('**/*').scanSync({ cwd: root })),
      catch: () => new WebAssetsChanged(),
    })

    const read = (path: string) =>
      Effect.map(
        fs.readFile(Bun.fileURLToPath(new URL(path, directory))),
        (bytes) => new Uint8Array(bytes),
      )

    for (const path of paths) {
      if (path.endsWith(compressedSuffix)) {
        continue
      }

      const compressed = `${path}${compressedSuffix}`

      assets.set(
        `./${path}`,
        webAsset(
          yield* read(path),
          Bun.file(path).type,
          paths.has(compressed) ? yield* read(compressed) : undefined,
        ),
      )
    }

    const after = yield* fs.stat(root)

    if (
      before.dev !== after.dev ||
      !Option.isSome(before.ino) ||
      !Option.contains(after.ino, before.ino.value)
    ) {
      return yield* new WebAssetsChanged()
    }

    return {
      scripts: Effect.succeed(assets),
      file: (path: string) => Effect.sync(() => assets.get(`./${path}`)),
    }
  })
