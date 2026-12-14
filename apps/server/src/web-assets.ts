import { Effect } from 'effect'

declare const HARNESS_BUNDLED: boolean

export const web = new URL(
  typeof HARNESS_BUNDLED === 'boolean' && HARNESS_BUNDLED ? './web/' : '../../web/',
  import.meta.url,
)

export const buildBrowserClient = (options: Pick<Bun.BuildConfig, 'outdir'> = {}) =>
  Bun.build({
    entrypoints: [
      Bun.fileURLToPath(new URL('src/main.ts', web)),
      Bun.fileURLToPath(new URL('src/dither-worker.ts', web)),
    ],
    target: 'browser',
    minify: true,
    ...options,
  })

export const browserClient: Effect.Effect<(name: string) => Blob | undefined> =
  typeof HARNESS_BUNDLED === 'boolean' && HARNESS_BUNDLED
    ? Effect.succeed((name) => Bun.file(new URL(`.${name}`, web)))
    : Effect.promise(() => buildBrowserClient()).pipe(
        Effect.map(
          ({ outputs }) =>
            (name: string) =>
              outputs.find(({ path }) => path.endsWith(name)),
        ),
      )
