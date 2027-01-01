import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { commit } from './worktree-placement.fixture.ts'

const repository = { owner: 'team', name: 'atlas' }

export const remoteStart = {
  background: true,
  remoteProject: repository,
  checkout: {
    _tag: 'NewWorktree',
    base: 'next',
    fromRemote: true,
    source: { remote: 'origin', branch: 'next' },
  },
} as const

export const remoteOrigin = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const origin = join(directory, 'upstream')
  const upload = join(directory, 'upload')

  const advance = git(origin, [...commit, '--quiet', '--allow-empty', '-m', 'Advance']).pipe(
    Effect.andThen(git(origin, ['rev-parse', 'HEAD'])),
  )

  yield* git(directory, ['init', '--quiet', '--initial-branch=next', origin])

  yield* fs.writeFileString(
    upload,
    `#!/bin/sh
exec git-upload-pack "$(dirname "$0")/upstream"
`,
    { mode: 0o700 },
  )

  const first = yield* advance

  const attach = (project: string) =>
    Effect.gen(function* () {
      yield* git(project, ['config', 'core.sshCommand', upload])

      yield* git(project, ['remote', 'add', 'origin', 'git@github.com:team/atlas.git'])

      yield* git(project, ['fetch', '--quiet', 'origin'])
    })

  return { origin, first, upload, advance, attach }
})
