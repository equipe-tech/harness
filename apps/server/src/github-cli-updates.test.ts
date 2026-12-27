import { expect, test } from 'bun:test'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, Layer } from 'effect'

import { GitHubCliUpdates } from './github-cli-updates.ts'
import { withGitHubStub } from './github-stub.test-utils.ts'

const gh = `#!/bin/sh
echo "gh version $(cat "$(dirname "$0")/version") (2026-01-01)"
`

const reading = (command: string, latest: string | null) =>
  Effect.gen(function* () {
    return yield* (yield* GitHubCliUpdates).status
  }).pipe(
    Effect.provide(
      GitHubCliUpdates.make(command, () => Effect.succeed(latest)).pipe(
        Layer.provide(BunServices.layer),
      ),
    ),
    Effect.runPromise,
  )

test.each([
  ['2.80.9', '2.108.0', 'Outdated'],
  ['2.81.0', '2.108.0', 'Available'],
  ['2.108.0', '2.108.0', 'Current'],
  ['2.109.0', '2.108.0', 'Current'],
  ['2.90.0', null, 'Current'],
] as const)('gh %s with %s released is %s', async (version, latest, state) => {
  const status = await withGitHubStub(gh, { version }, ({ command }) => reading(command, latest))

  expect(status).toMatchObject({ state, version, latest, homebrew: false })
})

const withHomebrew = <A>(
  brew: (directory: string) => string,
  run: (updates: GitHubCliUpdates['Service']) => Effect.Effect<A, unknown>,
) =>
  withGitHubStub(gh, { version: '2.80.0' }, async ({ directory }) => {
    const keg = join(directory, 'Cellar', 'gh', '2.80.0', 'bin')
    const bin = join(directory, 'bin')
    const calls = join(directory, 'brew-calls')

    await mkdir(keg, { recursive: true })

    await mkdir(bin)

    await writeFile(join(keg, 'gh'), gh.replace('$(dirname "$0")', directory), { mode: 0o755 })

    await writeFile(join(bin, 'brew'), `#!/bin/sh\necho "$*" >> "${calls}"\n${brew(directory)}\n`, {
      mode: 0o755,
    })

    await symlink(join(keg, 'gh'), join(bin, 'gh'))

    const result = await Effect.flatMap(GitHubCliUpdates, run).pipe(
      Effect.provide(
        GitHubCliUpdates.make(join(bin, 'gh'), () => Effect.succeed('2.108.0')).pipe(
          Layer.provide(BunServices.layer),
        ),
      ),
      Effect.runPromise,
    )

    return { result, calls: await readFile(calls, 'utf8') }
  })

const homebrewCli = (state: string, version: string) => ({
  state,
  version,
  minimum: '2.81.0',
  latest: '2.108.0',
  homebrew: true,
})

test('updates a Homebrew gh with the brew that installed it and reads the new version', async () => {
  const observed = await withHomebrew(
    (directory) => `printf 2.108.0 > "${directory}/version"`,
    ({ update }) => Effect.all([update, update], { concurrency: 2 }),
  )

  const current = homebrewCli('Current', '2.108.0')

  expect<unknown>(observed).toEqual({ result: [current, current], calls: 'upgrade gh\n' })
})

test('fails the update when Homebrew exits with an error and keeps reporting the old gh', async () => {
  const observed = await withHomebrew(
    () => 'exit 1',
    ({ update, status }) =>
      Effect.all([Effect.flip(update).pipe(Effect.map((error) => error.reason)), status]),
  )

  expect<unknown>(observed).toEqual({
    result: ['Unavailable', homebrewCli('Outdated', '2.80.0')],
    calls: 'upgrade gh\n',
  })
})
