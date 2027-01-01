import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'

import { git } from './git-checkout.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { withGitHubStub } from './github-stub.test-utils.ts'
import { localProjectFolders, ProjectFolders } from './project-folders.ts'

const stub = `#!/bin/sh
set -eu
case "$1" in
  auth) echo fixture ;;
  api) echo '{"login":"node"}' ;;
  repo)
    git init -q "$4"
    git -C "$4" remote add origin "$3"
    if [ -f "$(dirname "$0")/mirror" ]; then
      git -C "$4" config url.https://mirror.invalid/.insteadOf https://github.com/
    fi ;;
  *) exit 1 ;;
esac
`

const withPreparation = <A>(
  files: Readonly<Record<string, string>>,
  run: (
    home: string,
  ) => Effect.Effect<A, unknown, GitHubRepositories | ProjectFolders | FileSystem.FileSystem>,
  beforePublish = Effect.void,
) =>
  withGitHubStub(stub, files, ({ directory, command }) => {
    const catalog = threadCatalogLayer(join(directory, 'threads.sqlite'))
    const folders = localProjectFolders([], undefined, directory).pipe(Layer.provide(catalog))

    const publication = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        rename: (from: string, to: string) => Effect.andThen(beforePublish, fs.rename(from, to)),
      })),
    )

    const repositories = GitHubRepositories.make(command, directory).pipe(
      Layer.provide([catalog, folders, publication]),
    )

    return run(directory).pipe(
      Effect.provide(Layer.merge(folders, repositories)),
      Effect.provide(BunServices.layer),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )
  })

const clone = (path: string, name: string) =>
  Effect.flatMap(GitHubRepositories, (repositories) =>
    Stream.runCollect(repositories.clone({ owner: 'team', name, path, login: 'node' }, true)),
  )

const checkout = Effect.fnUntraced(function* (home: string, name: string) {
  const path = join(home, name)

  yield* git(home, ['init', '-q', path])

  yield* git(path, ['remote', 'add', 'origin', 'git@github.com:team/atlas.git'])

  return path
})

test('a rewritten origin prevents publishing the staged clone and frees the target', async () => {
  const publishing = Deferred.makeUnsafe<void>()

  const observed = await withPreparation(
    { mirror: '' },
    (home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const folders = yield* ProjectFolders
        const work = join(home, 'work')
        const target = join(work, 'atlas')

        const result = yield* clone(target, 'atlas').pipe(
          Effect.match({ onSuccess: (events) => events, onFailure: ({ reason }) => reason }),
        )

        return { result, projects: yield* folders.list, left: yield* fs.readDirectory(work) }
      }),
    Effect.asVoid(Deferred.succeed(publishing, undefined)),
  )

  expect(Deferred.isDoneUnsafe(publishing)).toBe(false)
  expect(observed).toEqual({ result: 'OriginMismatch', projects: [], left: [] })
})

test('concurrent node clones with different paths and case return one checkout', async () => {
  const observed = await withPreparation({}, (home) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folders = yield* ProjectFolders
      const work = join(home, 'work')

      const [first, second] = yield* Effect.all(
        [clone(join(work, 'lower'), 'atlas'), clone(join(work, 'upper'), 'Atlas')],
        { concurrency: 2 },
      )

      return { first, second, projects: yield* folders.list, paths: yield* fs.readDirectory(work) }
    }),
  )

  expect(observed.paths).toHaveLength(1)
  expect(observed.projects).toHaveLength(1)

  expect(observed.first).toMatchObject([
    { _tag: 'Added', project: { path: observed.projects[0]?.path } },
  ])

  expect(observed.second).toEqual(observed.first)
})

test('a node adoption waiting for a clone reuses the newly registered root', async () => {
  const publishing = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const observed = await withPreparation(
    {},
    (home) =>
      Effect.gen(function* () {
        const repositories = yield* GitHubRepositories
        const folders = yield* ProjectFolders
        const source = yield* checkout(home, 'other')
        const target = join(home, 'atlas')
        const cloning = yield* Effect.forkChild(clone(target, 'atlas'))

        yield* Deferred.await(publishing)

        const waiting = yield* Effect.forkChild(
          repositories.adopt(source, { owner: 'Team', name: 'Atlas' }),
          { startImmediately: true },
        )

        yield* Deferred.succeed(release, undefined)

        const events = yield* Fiber.join(cloning)
        const adopted = yield* Fiber.join(waiting)
        const projects = yield* folders.list

        return { target, events, adopted, projects: projects.map(({ path }) => path) }
      }),
    Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release))),
  )

  const project = { name: 'atlas', path: observed.target }

  expect(observed.events).toEqual([{ _tag: 'Added', project }])
  expect(observed.adopted).toEqual(project)
  expect(observed.projects).toEqual([observed.target])
})

test('node adoption and reuse require a single effective fetch URL', async () => {
  const observed = await withPreparation({}, (home) =>
    Effect.gen(function* () {
      const folders = yield* ProjectFolders
      const repositories = yield* GitHubRepositories
      const path = yield* checkout(home, 'atlas')
      const expected = { owner: 'team', name: 'atlas' }

      yield* git(path, ['remote', 'set-url', '--add', 'origin', 'git@github.com:team/other.git'])

      const refused = yield* Effect.flip(repositories.adopt(path, expected))
      const before = yield* folders.list

      yield* folders.add(path)

      const missing = yield* Effect.flip(repositories.adopt(join(home, 'missing'), expected))

      return { refused: refused.reason, before, missing: missing.reason }
    }),
  )

  expect(observed).toEqual({ refused: 'InvalidInput', before: [], missing: 'NotFound' })
})

test('preparation rejects ambiguous matches without creating another project', async () => {
  const observed = await withPreparation({}, (home) =>
    Effect.gen(function* () {
      const folders = yield* ProjectFolders
      const repositories = yield* GitHubRepositories
      const path = join(home, 'third')

      yield* folders.add(yield* checkout(home, 'first'))

      yield* folders.add(yield* checkout(home, 'second'))

      const adopted = yield* Effect.flip(repositories.adopt(path, { owner: 'team', name: 'Atlas' }))
      const cloned = yield* Effect.flip(clone(path, 'atlas'))

      return [adopted.reason, cloned.reason, (yield* folders.inspect(path)).exists]
    }),
  )

  expect(observed).toEqual(['AmbiguousProject', 'AmbiguousProject', false])
})
