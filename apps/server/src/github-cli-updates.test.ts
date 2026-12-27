import { expect, test } from 'bun:test'
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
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

test('updates a Homebrew gh with the brew that installed it and reads the new version', async () => {
  const observed = await withGitHubStub(gh, {}, async ({ directory }) => {
    const keg = join(directory, 'Cellar', 'gh', '2.80.0', 'bin')
    const bin = join(directory, 'bin')

    await mkdir(keg, { recursive: true })

    await mkdir(bin)

    await writeFile(join(keg, 'gh'), gh.replace('$(dirname "$0")', directory))

    await writeFile(join(directory, 'version'), '2.80.0')

    await writeFile(
      join(bin, 'brew'),
      `#!/bin/sh\necho "$*" >> "${directory}/brew-calls"\nprintf 2.108.0 > "${directory}/version"\n`,
    )

    await chmod(join(keg, 'gh'), 0o755)

    await chmod(join(bin, 'brew'), 0o755)

    await symlink(join(keg, 'gh'), join(bin, 'gh'))

    const updated = await Effect.gen(function* () {
      const updates = yield* GitHubCliUpdates

      return yield* Effect.all([updates.update, updates.update], { concurrency: 2 })
    }).pipe(
      Effect.provide(
        GitHubCliUpdates.make(join(bin, 'gh'), () => Effect.succeed('2.108.0')).pipe(
          Layer.provide(BunServices.layer),
        ),
      ),
      Effect.runPromise,
    )

    return { updated, calls: await readFile(join(directory, 'brew-calls'), 'utf8') }
  })

  const current = {
    state: 'Current' as const,
    version: '2.108.0',
    minimum: '2.81.0',
    latest: '2.108.0',
    homebrew: true,
  }

  expect(observed).toEqual({ updated: [current, current], calls: 'upgrade gh\n' })
})
