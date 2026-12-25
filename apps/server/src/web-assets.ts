import { Data, Effect, FileSystem, Option } from 'effect'

declare const HARNESS_BROWSER_CLIENT: string

export const web = new URL('../../web/', import.meta.url)

const browserEntries = ['main', 'dither-worker', 'highlight-worker'] as const

type BrowserEntry = (typeof browserEntries)[number]

const browserBundle = (entry: BrowserEntry, options: Pick<Bun.BuildConfig, 'outdir'>) =>
  Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL(`src/${entry}.ts`, web))],
    target: 'browser',
    splitting: entry === 'main',
    naming: { chunk: 'chunks/[hash].[ext]', asset: 'chunks/[hash].[ext]' },
    minify: true,
    ...options,
  })

export const buildBrowserClient = (options: Pick<Bun.BuildConfig, 'outdir'> = {}) =>
  Promise.all(browserEntries.map((entry) => browserBundle(entry, options)))

const developmentScripts = Effect.promise(async () => {
  const bundles = await buildBrowserClient()

  return new Map(
    bundles.flatMap(({ outputs }) => outputs.map((file) => [file.path, file] as const)),
  )
})

class WebAssetsChanged extends Data.TaggedError('WebAssetsChanged') {}

const packagedClient =
  typeof HARNESS_BROWSER_CLIENT === 'string'
    ? new URL(HARNESS_BROWSER_CLIENT, import.meta.url)
    : undefined

export const browserAssets = (directory = packagedClient) =>
  Effect.gen(function* () {
    if (!directory) {
      return {
        scripts: yield* Effect.cached(developmentScripts),
        file: (path: string) => Bun.file(new URL(path, web)),
      }
    }

    const fs = yield* FileSystem.FileSystem
    const root = Bun.fileURLToPath(directory)
    const assets = new Map<string, Blob>()
    const before = yield* fs.stat(root)

    const paths = yield* Effect.try({
      try: () => [...new Bun.Glob('**/*').scanSync({ cwd: root })],
      catch: () => new WebAssetsChanged(),
    })

    for (const path of paths) {
      const file = Bun.fileURLToPath(new URL(path, directory))
      const bytes = yield* fs.readFile(file)

      assets.set(`./${path}`, new Blob([bytes], { type: Bun.file(file).type }))
    }

    const after = yield* fs.stat(root)

    if (
      before.dev !== after.dev ||
      !Option.isSome(before.ino) ||
      !Option.contains(after.ino, before.ino.value)
    ) {
      return yield* new WebAssetsChanged()
    }

    return { scripts: Effect.succeed(assets), file: (path: string) => assets.get(`./${path}`) }
  })
