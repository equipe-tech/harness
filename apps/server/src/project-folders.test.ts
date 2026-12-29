import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { retiredModel } from '@harness/agent-loop/model-provider'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'

import { withOtherProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git } from './git-checkout.ts'
import { localProjectFolders, ProjectFolders } from './project-folders.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { commit } from './worktree-placement.fixture.ts'

test('model options only load connected accounts on request and keep the browser choices current', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const catalog = threadCatalogLayer(database)

      const models = withOtherProvider.map((model) =>
        model.id === 'stub' ? retiredModel(model) : model,
      )

      let calls = 0

      const accounts = Effect.sync(() => [
        { provider: 'Codex' as const, id: 'work', label: `Work ${++calls}` },
      ])

      const folders = Context.get(
        yield* Layer.build(
          localProjectFolders(models, () => accounts).pipe(Layer.provide(catalog)),
        ),
        ProjectFolders,
      )

      const options = yield* folders.threadOptions(false)

      expect(options.accounts).toEqual([])
      expect(calls).toBe(0)
      expect(options.models.map(({ id }) => id)).toEqual(['stub-claude', 'stub-mini'])
      expect(options).not.toHaveProperty('projects')

      const explicit = yield* folders.threadOptions(true)

      expect(explicit.accounts).toEqual([{ provider: 'Codex', id: 'work', label: 'Work 1' }])

      const chat = yield* folders.newChat

      expect(chat.models.map(({ id }) => id)).toEqual(['stub-claude', 'stub-mini'])
      expect(chat.accounts).toEqual([{ provider: 'Codex', id: 'work', label: 'Work 2' }])
      expect(chat.projects).toEqual([{ path: cwd, name: 'project' }])
    }),
  ))

test('the project check respects implicit folders, linked checkouts and explicit removal', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const project = '/linked-project'
      const worktree = '/linked-worktree'

      yield* catalog.create({
        project,
        cwd: worktree,
        systemPrompt: 'Fixture',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      })

      expect(yield* catalog.hasProject(cwd)).toBe(true)
      expect(yield* catalog.hasProject(project)).toBe(true)
      expect(yield* catalog.hasProject(worktree)).toBe(false)

      yield* catalog.removeProject(project, 1)

      expect(yield* catalog.hasProject(project)).toBe(false)

      yield* catalog.addProject(project)

      expect(yield* catalog.hasProject(project)).toBe(true)
    }),
  ))

test('reads the default branch of the remote while another branch is checked out', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const catalog = threadCatalogLayer(database)

      const folders = Context.get(
        yield* Layer.build(localProjectFolders([]).pipe(Layer.provide(catalog))),
        ProjectFolders,
      )

      yield* git(cwd, ['init', '--quiet', '--initial-branch=trunk'])

      yield* git(cwd, [...commit, '--quiet', '--allow-empty', '-m', 'Start'])

      yield* git(cwd, ['switch', '--quiet', '-c', 'feature'])

      yield* git(cwd, ['remote', 'add', 'origin', cwd])

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/trunk', 'HEAD'])

      expect(yield* folders.checkout(cwd)).not.toHaveProperty('defaultBranch')

      yield* git(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'])

      expect(yield* folders.checkout(cwd)).toMatchObject({
        current: 'feature',
        defaultBranch: 'trunk',
      })

      yield* git(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/backup/trunk'])

      yield* git(cwd, ['update-ref', 'refs/remotes/backup/trunk', 'HEAD'])

      expect(yield* folders.checkout(cwd)).not.toHaveProperty('defaultBranch')

      yield* git(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'])

      yield* git(cwd, ['config', '--remove-section', 'remote.origin'])

      expect(yield* folders.checkout(cwd)).not.toHaveProperty('defaultBranch')
    }),
  ))

test('skips vanished and replaced folders and fills their places with later matches', async () => {
  const stable = Array.from({ length: 99 }, (_, index) => `project-${100 + index}`)

  const names = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })
    const root = join(home, 'projects')

    yield* fs.makeDirectory(root)

    for (const name of ['deleted', 'file', ...stable, 'remaining', 'truncated']) {
      yield* fs.makeDirectory(join(root, name))
    }

    const files = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      readDirectoryEntries: (path) =>
        Effect.gen(function* () {
          const entries = yield* fs.readDirectoryEntries(path)

          yield* fs.remove(join(root, 'deleted'))

          yield* fs.remove(join(root, 'file'))

          yield* fs.writeFileString(join(root, 'file'), 'not a directory')

          return entries
        }),
    })

    const folders = localProjectFolders([], undefined, home).pipe(
      Layer.provide([threadCatalogLayer(join(home, 'threads.sqlite')), files]),
    )

    const rows = yield* ProjectFolders.use((service) => service.browse('~/projects/')).pipe(
      Effect.provide(folders),
    )

    return rows.map(({ name }) => name)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(names).toEqual([...stable, 'remaining'])
})

test('keeps the default folder across restarts and rejects a path that is not a folder', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })
    const filename = join(directory, 'threads.sqlite')
    const chosen = join(directory, 'projects')
    const file = join(directory, 'notes.txt')

    yield* fs.makeDirectory(chosen)

    yield* fs.writeFileString(file, 'notes')

    const folders = () =>
      localProjectFolders([]).pipe(Layer.provide([threadCatalogLayer(filename), BunServices.layer]))

    const saved = yield* ProjectFolders.use((service) => service.setDefaultFolder(chosen)).pipe(
      Effect.provide(folders()),
    )

    const rejected = yield* ProjectFolders.use((service) => service.setDefaultFolder(file)).pipe(
      Effect.flip,
      Effect.provide(folders()),
    )

    const reopened = yield* ProjectFolders.use((service) => service.defaults).pipe(
      Effect.provide(folders()),
    )

    return { saved, rejected: rejected.reason, reopened, real: yield* fs.realPath(chosen) }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result.saved.folder).toBe(result.real)
  expect(result.rejected).toBe('InvalidInput')
  expect(result.reopened.folder).toBe(result.real)
})

test('falls back from a removed default folder to ~/Workspaces and then to the home folder', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })
    const home = yield* fs.realPath(scratch)
    const chosen = join(home, 'projects')
    const workspaces = join(home, 'Workspaces')

    yield* fs.makeDirectory(chosen)

    yield* fs.makeDirectory(workspaces)

    const folders = localProjectFolders([], undefined, home).pipe(
      Layer.provide([threadCatalogLayer(join(home, 'threads.sqlite')), BunServices.layer]),
    )

    return yield* ProjectFolders.use((service) =>
      Effect.gen(function* () {
        const saved = yield* service.setDefaultFolder(chosen)

        yield* fs.remove(chosen)

        const withWorkspaces = yield* service.defaults

        yield* fs.remove(workspaces)

        const withoutWorkspaces = yield* service.defaults

        return [saved.folder, withWorkspaces.folder, withoutWorkspaces.folder]
      }),
    ).pipe(Effect.provide(folders))
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result).toEqual(['~/projects', '~/Workspaces', '~'])
})

test('marks an added project when the browser reaches it through a symlinked folder', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-folders-' })

      for (const name of ['app', 'other']) {
        yield* fs.makeDirectory(join(home, 'data', name), { recursive: true })
      }

      yield* fs.symlink(join(home, 'data'), join(home, 'work'))

      const folders = Context.get(
        yield* Layer.build(
          localProjectFolders([], undefined, home).pipe(
            Layer.provide(threadCatalogLayer(join(home, 'threads.sqlite'))),
          ),
        ),
        ProjectFolders,
      )

      const { path: saved } = yield* folders.add('~/work/app')

      const rows = yield* folders.browse('~/work/')

      expect(rows).toEqual([
        {
          name: 'app',
          path: join(home, 'work', 'app'),
          project: saved,
          git: false,
          branch: null,
          added: true,
        },
        {
          name: 'other',
          path: join(home, 'work', 'other'),
          git: false,
          branch: null,
          added: false,
        },
      ])
    }),
  ))
