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

export const browserClient = Effect.promise(async () => {
  if (bundled) {
    const scripts = new Map<string, Blob>()
    const files = new Bun.Glob('**/*.js')

    for await (const path of files.scan({ cwd: Bun.fileURLToPath(web) })) {
      scripts.set(`./${path}`, Bun.file(new URL(path, web)))
    }

    return scripts
  }

  const bundles = await buildBrowserClient()

  return new Map(
    bundles.flatMap(({ outputs }) => outputs.map((file) => [file.path, file] as const)),
  )
})
