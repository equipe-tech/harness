import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type {
  CreateProject,
  ProjectCreation as ProjectCreationEvent,
} from '@harness/contracts/project-creation'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Stream } from 'effect'

import { ProjectCreation } from './project-creation.ts'
import { ProjectFolders, localProjectFolders } from './project-folders.ts'

const stub = `#!/bin/sh
dir="$(dirname "$0")"
if [ "$1" = auth ] && [ "$2" = token ]; then
  [ ! -f "$dir/missing-token" ] || exit 1
  echo fixture-ana
  exit 0
fi
if [ "$1" = auth ] && [ "$2" = status ]; then
  login=ana
  if [ -f "$dir/switched" ]; then login=ben; fi
  printf '{"hosts":{"github.com":[{"active":true,"state":"success","login":"%s"}]}}' "$login"
  exit 0
fi
[ "$GH_TOKEN" = fixture-ana ] || exit 1
if [ "$1" = api ] && [ "$4" = user ]; then
  if [ -f "$dir/switch" ]; then touch "$dir/switched"; fi
  printf '{"login":"ana"}'
  exit 0
fi
printf '%s\\n' "$@" > "$dir/arguments"
if [ -f "$dir/refuse" ]; then
  printf 'GraphQL: ana does not have the correct permissions to execute \`CreateRepository\` (createRepository)\\n' >&2
  exit 1
fi
`

type Setup = {
  readonly files?: Readonly<Record<string, string>>
  readonly existing?: boolean
  readonly failedAdd?: boolean
  readonly locate?: (home: string) => Promise<string>
}

const failingAdd = Layer.effect(
  ProjectFolders,
  Effect.gen(function* () {
    const service = yield* ProjectFolders

    return ProjectFolders.of({
      ...service,
      add: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    })
  }),
)

const create = async (
  { files = {}, existing = false, failedAdd = false, locate }: Setup,
  request: CreateProject,
) => {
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

    const creationFolders = failedAdd ? failingAdd.pipe(Layer.provide(folders)) : folders

    const layer = Layer.mergeAll(
      ProjectCreation.make(command, directory).pipe(
        Layer.provide([creationFolders, BunServices.layer]),
      ),
      folders,
    )

    const location = locate === undefined ? join(directory, 'work') : await locate(directory)

    const target = join(location, request.name)

    if (existing) {
      await mkdir(target, { recursive: true })

      await writeFile(join(target, 'notes.txt'), 'kept')
    }

    return await Effect.gen(function* () {
      const creation = yield* ProjectCreation
      const events: Array<ProjectCreationEvent> = []

      const failure = yield* creation.create({ ...request, location }).pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.match({ onSuccess: () => null, onFailure: ({ reason }) => reason }),
      )

      const { projects } = yield* (yield* ProjectFolders).newChat

      return {
        events,
        failure,
        target,
        entries: yield* Effect.promise(() => readdir(location).catch(() => [])),
        notes: yield* Effect.promise(() =>
          readFile(join(target, 'notes.txt'), 'utf8').catch(() => null),
        ),
        git: existsSync(join(target, '.git')),
        claimed: existsSync(target),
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

test('rejects a different GitHub account before creating the folder', async () => {
  const observed = await create(
    {},
    {
      name: 'ledger',
      location: '',
      github: { login: 'ben', owner: 'equipe-tech', visibility: 'Private' },
    },
  )

  expect([observed.failure, observed.entries, observed.events, observed.arguments]).toEqual([
    'InvalidAccount',
    [],
    [],
    '',
  ])
})

test('rejects an account switch during verification before creating the folder', async () => {
  const observed = await create(
    { files: { switch: '' } },
    { name: 'ledger', location: '', github: { login: 'ana', owner: 'ana', visibility: 'Private' } },
  )

  expect([observed.failure, observed.entries, observed.events, observed.arguments]).toEqual([
    'InvalidAccount',
    [],
    [],
    '',
  ])
})

test('keeps the initialized folder for a legacy request without a GitHub credential', async () => {
  const observed = await create(
    { files: { 'missing-token': '' } },
    { name: 'ledger', location: '', github: { owner: 'ana', visibility: 'Private' } },
  )

  expect(observed.events.map(({ _tag }) => _tag)).toEqual(['FolderCreated', 'GitHubFailed'])
  expect(observed.events.at(-1)).toMatchObject({ reason: 'Failed' })

  expect([observed.git, observed.failure, observed.projects, observed.arguments]).toEqual([
    true,
    null,
    [],
    '',
  ])
})

test('creates a Git folder, its GitHub repository, and the project', async () => {
  const observed = await create(
    {},
    {
      name: 'ledger',
      location: '',
      github: { login: 'ana', owner: 'equipe-tech', visibility: 'Private' },
    },
  )

  expect(observed.failure).toBeNull()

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
    { files: { refuse: '' } },
    { name: 'ledger', location: '', github: { owner: 'equipe-tech', visibility: 'Public' } },
  )

  expect(observed.git).toBe(true)

  expect(observed.arguments).toContain('--public\n')

  expect(observed.arguments).not.toContain('--private')

  expect(observed.events.at(-1)).toEqual({
    _tag: 'GitHubFailed',
    reason: 'Forbidden',
    message:
      'ana does not have the correct permissions to execute `CreateRepository` (createRepository)',
  })

  expect(observed.projects).toEqual([])
})

test('refuses an existing destination and leaves its files', async () => {
  const observed = await create({ existing: true }, { name: 'ledger', location: '', github: null })

  expect([observed.failure, observed.notes, observed.entries, observed.projects]).toEqual([
    'InvalidInput',
    'kept',
    ['ledger'],
    [],
  ])
})

const symlinkedLocation = (folder: string) => async (home: string) => {
  await mkdir(join(home, folder))

  await symlink(join(home, folder), join(home, 'work'))

  return join(home, 'work')
}

const missingParentInLinkedAgents = async (home: string) => {
  await mkdir(join(home, 'shared'))

  await symlink(join(home, 'shared'), join(home, '.agents'))

  return join(home, '.agents', 'AGENTS.md')
}

test.each([
  ['inside ~/.harness through a symlinked location', 'AGENTS.md', symlinkedLocation('.harness')],
  ['inside ~/.agents through a symlinked location', 'AGENTS.md', symlinkedLocation('.agents')],
  ['at the absent ~/.agents itself', '.agents', async (home: string) => home],
  ['under a missing parent in a symlinked ~/.agents', 'rules', missingParentInLinkedAgents],
] as const)('refuses a destination %s', async (_, name, locate) => {
  const observed = await create({ locate }, { name, location: '', github: null })

  expect([observed.failure, observed.claimed, observed.projects]).toEqual([
    'InvalidInput',
    false,
    [],
  ])
})

test('removes the claimed destination and its staging folder when Git init fails', async () => {
  const config = process.env['GIT_CONFIG_GLOBAL']

  const broken = join(await realpath(tmpdir()), `harness-broken-${process.pid}.gitconfig`)

  await writeFile(broken, '[init\n')

  process.env['GIT_CONFIG_GLOBAL'] = broken

  try {
    const observed = await create({}, { name: 'ledger', location: '', github: null })

    expect([observed.failure, observed.entries, observed.projects]).toEqual(['Unavailable', [], []])
  } finally {
    if (config === undefined) {
      delete process.env['GIT_CONFIG_GLOBAL']
    } else {
      process.env['GIT_CONFIG_GLOBAL'] = config
    }

    await rm(broken, { force: true })
  }
})

test('keeps the Git folder and reports no project when the catalog write fails after GitHub', async () => {
  const observed = await create(
    { failedAdd: true },
    { name: 'ledger', location: '', github: { owner: 'equipe-tech', visibility: 'Private' } },
  )

  expect(observed.events.map(({ _tag }) => _tag)).toEqual(['FolderCreated', 'GitHubCreated'])

  expect([observed.failure, observed.git]).toEqual(['Unavailable', true])
})

test('accepts a typed destination at the folder path limit after the home folder expands it', async () => {
  const name = 'ledger'
  const location = `~/${'a'.repeat(1024 - name.length - 3)}`

  const result = await Effect.gen(function* () {
    const creation = yield* ProjectCreation

    return yield* creation
      .create({ name, location, github: null })
      .pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.match({ onSuccess: () => 'Created', onFailure: ({ reason }) => reason }),
      )
  }).pipe(
    Effect.provide(
      ProjectCreation.make('gh', '/nonexistent-home').pipe(
        Layer.provide([
          localProjectFolders([]).pipe(
            Layer.provide([threadCatalogLayer(':memory:'), BunServices.layer]),
          ),
          BunServices.layer,
        ]),
      ),
    ),
    Effect.runPromise,
  )

  expect(result).not.toBe('InvalidInput')
})
