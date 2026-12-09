import { expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Stream } from 'effect'

import { GitHubRepositories } from './github-repositories.ts'
import { ProjectFolders, localProjectFolders } from './project-folders.ts'

const stub = `#!/bin/sh
dir="$(dirname "$0")"
case "$1" in
  api) cat "$dir/repos.json" ;;
  repo)
    target="$4"
    printf 'Cloning into %s...\\n' "$target" >&2
    printf 'Receiving objects:  10%% (1/10)\\rReceiving objects:  60%% (6/10)\\r' >&2
    printf 'Receiving objects: 100%% (10/10), done.\\n' >&2
    if [ -f "$dir/hang" ]; then exec sleep 30; fi
    if [ -f "$dir/fail" ]; then
      printf 'remote: Repository not found.\\nfatal: repository not found\\n' >&2
      exit 128
    fi
    printf 'cloned' > "$target/README.md"
    ;;
esac
`

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

const withRepositories = async <A>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Effect.Effect<A, unknown, GitHubRepositories | ProjectFolders>,
) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'harness-repos-')))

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
      GitHubRepositories.make(command).pipe(Layer.provide([folders, catalog, BunServices.layer])),
      folders,
    )

    return await run(directory).pipe(Effect.provide(layer), Effect.runPromise)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const row = (owner: string, name: string, pushed: string | null) => ({
  name,
  owner: { login: owner },
  private: owner !== 'octocat',
  language: 'TypeScript',
  pushed_at: pushed,
})

test('lists repositories and marks the one that an added project tracks', async () => {
  const repositories = await withRepositories(
    {
      'repos.json': JSON.stringify([
        row('equipe-tech', 'serra-corretora', '2026-12-01T10:00:00Z'),
        row('octocat', '.github', null),
        row('octocat', '-flag', null),
      ]),
    },
    (directory) =>
      Effect.gen(function* () {
        const project = join(directory, 'serra')

        yield* Effect.promise(() => mkdir(project))

        yield* Effect.promise(() =>
          Bun.$`git init -q && git remote add origin git@github.com:Equipe-Tech/Serra-Corretora.git`
            .cwd(project)
            .quiet(),
        )

        const folders = yield* ProjectFolders

        yield* folders.add(project)

        const repositories = yield* GitHubRepositories

        return (yield* repositories.list).repositories
      }),
  )

  expect(
    repositories.map(({ owner, name, pushedAt, project }) => ({
      owner,
      name,
      pushedAt,
      project: project?.name ?? null,
    })),
  ).toEqual([
    {
      owner: 'equipe-tech',
      name: 'serra-corretora',
      pushedAt: Date.parse('2026-12-01T10:00:00Z'),
      project: 'serra',
    },
    { owner: 'octocat', name: '.github', pushedAt: null, project: null },
  ])
})

const cloneLedger = (path: string) =>
  Effect.gen(function* () {
    const repositories = yield* GitHubRepositories

    return yield* Stream.runCollect(repositories.clone({ owner: 'octocat', name: 'ledger', path }))
  }).pipe(Effect.match({ onSuccess: (events) => events, onFailure: ({ reason }) => reason }))

test('clones into a new folder with progress and adds it as a project', async () => {
  const observed = await withRepositories({}, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'work', 'ledger')
      const events = yield* cloneLedger(target)
      const readme = yield* Effect.promise(() => readFile(join(target, 'README.md'), 'utf8'))

      return { events, readme, target }
    }),
  )

  expect(observed.readme).toBe('cloned')

  expect(observed.events).toEqual([
    { _tag: 'Cloning', phase: 'Receiving objects', percent: 10, done: 1, total: 10 },
    { _tag: 'Cloning', phase: 'Receiving objects', percent: 60, done: 6, total: 10 },
    { _tag: 'Cloning', phase: 'Receiving objects', percent: 100, done: 10, total: 10 },
    { _tag: 'Added', project: { name: 'ledger', path: observed.target } },
  ])
})

test('reports the git failure and removes the folder that the clone created', async () => {
  const observed = await withRepositories({ fail: '' }, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'ledger')
      const events = yield* cloneLedger(target)

      return { events, left: yield* Effect.promise(() => exists(target)) }
    }),
  )

  expect(observed.left).toBe(false)

  expect(observed.events).toContainEqual({ _tag: 'Failed', message: 'repository not found' })
})

test('refuses an existing folder and leaves its files', async () => {
  const observed = await withRepositories({}, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'taken')

      yield* Effect.promise(() => mkdir(target))

      yield* Effect.promise(() => writeFile(join(target, 'notes.txt'), 'mine'))

      const result = yield* cloneLedger(target)

      return {
        result,
        notes: yield* Effect.promise(() => readFile(join(target, 'notes.txt'), 'utf8')),
      }
    }),
  )

  expect(observed).toEqual({ result: 'InvalidInput', notes: 'mine' })
})

test('removes the partial folder when the client stops the clone', async () => {
  const observed = await withRepositories({ hang: '' }, (directory) =>
    Effect.gen(function* () {
      const target = join(directory, 'ledger')

      const repositories = yield* GitHubRepositories

      const first = yield* Stream.runCollect(
        repositories.clone({ owner: 'octocat', name: 'ledger', path: target }).pipe(Stream.take(1)),
      )

      return { first, left: yield* Effect.promise(() => exists(target)) }
    }),
  )

  expect(observed).toEqual({
    first: [{ _tag: 'Cloning', phase: 'Receiving objects', percent: 10, done: 1, total: 10 }],
    left: false,
  })
})
