import { Data, Effect, FileSystem, Option } from 'effect'

declare const HARNESS_BUNDLED: boolean

const bundled = typeof HARNESS_BUNDLED === 'boolean' && HARNESS_BUNDLED

export const web = new URL(bundled ? './web/' : '../../web/', import.meta.url)

const browserBundle = (entry: 'main' | 'dither-worker', options: Pick<Bun.BuildConfig, 'outdir'>) =>
  Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL(`src/${entry}.ts`, web))],
    target: 'browser',
    splitting: entry === 'main',
    naming: { chunk: 'chunks/[hash].[ext]' },
    minify: true,
    ...options,
  })

export const buildBrowserClient = (options: Pick<Bun.BuildConfig, 'outdir'> = {}) =>
  Promise.all([browserBundle('main', options), browserBundle('dither-worker', options)])

const developmentScripts = Effect.promise(async () => {
  const bundles = await buildBrowserClient()

  return new Map(
    bundles.flatMap(({ outputs }) => outputs.map((file) => [file.path, file] as const)),
  )
})

class WebAssetsChanged extends Data.TaggedError('WebAssetsChanged') {}

const packagedClient = Bun.isStandaloneExecutable
  ? new URL('../dist/web/', import.meta.url)
  : bundled
    ? web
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
