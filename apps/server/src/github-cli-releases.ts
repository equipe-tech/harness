import { Cache, Effect, Exit, Option, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

const Formula = Schema.Struct({ versions: Schema.Struct({ stable: Schema.NonEmptyString }) })

const Release = Schema.Struct({ tag_name: Schema.NonEmptyString })

const released = /^v?(\d+\.\d+\.\d+)$/u

export const gitHubCliReleases = Effect.gen(function* () {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)

  const homebrew = client.get('https://formulae.brew.sh/api/formula/gh.json').pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Formula)),
    Effect.map(({ versions }) => versions.stable),
  )

  const github = client.get('https://api.github.com/repos/cli/cli/releases/latest').pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
    Effect.map((release) => release.tag_name),
  )

  const releases = yield* Cache.makeWith(
    (source: 'Homebrew' | 'GitHub') =>
      (source === 'Homebrew' ? homebrew : github).pipe(
        Effect.flatMap((name) =>
          Effect.fromOption(Option.fromUndefinedOr(released.exec(name)?.[1])),
        ),
        Effect.timeout('4 seconds'),
      ),
    {
      capacity: 2,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? '6 hours' : '1 minute'),
    },
  )

  return (homebrewInstall: boolean) =>
    Cache.get(releases, homebrewInstall ? 'Homebrew' : 'GitHub').pipe(
      Effect.orElseSucceed(() => null),
    )
})
