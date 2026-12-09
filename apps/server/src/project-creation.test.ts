import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { CreateProject } from '@harness/contracts/project-creation'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Stream } from 'effect'

import { ProjectCreation } from './project-creation.ts'
import { ProjectFolders, localProjectFolders } from './project-folders.ts'

const stub = `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$@" > "$dir/arguments"
if [ -f "$dir/refuse" ]; then
  printf 'GraphQL: ana does not have the correct permissions to execute \`CreateRepository\` (createRepository)\\n' >&2
  exit 1
fi
`

const create = async (files: Readonly<Record<string, string>>, request: CreateProject) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'harness-create-')))

  const command = join(directory, 'gh')

  try {
    await writeFile(command, stub)

    await chmod(command, 0o755)

    await Promise.all(
      Object.entries(files).map(([name, content]) => writeFile(join(directory, name), content)),
    )

    const catalog = threadCatalogLayer(join(directory, 'threads.sqlite'))

    const folders = localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer]))

    const layer = Layer.mergeAll(
      ProjectCreation.make(command).pipe(Layer.provide([folders, BunServices.layer])),
      folders,
    )

    const target = join(directory, 'work', request.name)

    return await Effect.gen(function* () {
      const creation = yield* ProjectCreation
      const location = join(directory, 'work')
      const events = yield* Stream.runCollect(creation.create({ ...request, location }))
      const { projects } = yield* (yield* ProjectFolders).newChat

      return {
        events,
        target,
        git: existsSync(join(target, '.git')),
        arguments: yield* Effect.promise(() =>
          readFile(join(directory, 'arguments'), 'utf8').catch(() => ''),
        ),
        projects: projects.map(({ path }) => path),
      }
    }).pipe(Effect.provide(layer), Effect.runPromise)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('creates a Git folder, its GitHub repository, and the project', async () => {
  const observed = await create(
    {},
    { name: 'ledger', location: '', github: { owner: 'equipe-tech', visibility: 'Private' } },
  )

  expect(observed.git).toBe(true)

  expect(observed.arguments.trim().split('\n')).toEqual([
    'repo',
    'create',
    'equipe-tech/ledger',
    '--private',
    '--source',
    observed.target,
    '--remote',
    'origin',
  ])

  expect(observed.events.map(({ _tag }) => _tag)).toEqual([
    'FolderCreated',
    'GitHubCreated',
    'Added',
  ])

  expect(observed.projects).toEqual([observed.target])
})

test('keeps the folder and adds no project when GitHub refuses the repository', async () => {
  const observed = await create(
    { refuse: '' },
    { name: 'ledger', location: '', github: { owner: 'equipe-tech', visibility: 'Public' } },
  )

  expect(observed.git).toBe(true)

  expect(observed.events.at(-1)).toEqual({
    _tag: 'GitHubFailed',
    reason: 'Forbidden',
    message:
      'ana does not have the correct permissions to execute `CreateRepository` (createRepository)',
  })

  expect(observed.projects).toEqual([])
})
