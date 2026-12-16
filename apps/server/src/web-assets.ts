import { Effect } from 'effect'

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

export const browserAssets = (directory = bundled ? web : undefined) =>
  Effect.gen(function* () {
    if (!directory) {
      return {
        scripts: yield* Effect.cached(developmentScripts),
        file: (path: string) => Bun.file(new URL(path, web)),
      }
    }

    const assets = yield* Effect.promise(async () => {
      const files = new Bun.Glob('**/*')
      const snapshot = new Map<string, Blob>()

      for await (const path of files.scan({ cwd: Bun.fileURLToPath(directory) })) {
        const file = Bun.file(new URL(path, directory))

        snapshot.set(`./${path}`, new Blob([await file.bytes()], { type: file.type }))
      }

      return snapshot
    })

    return { scripts: Effect.succeed(assets), file: (path: string) => assets.get(`./${path}`) }
  })
