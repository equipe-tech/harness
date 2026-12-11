import { expect, test } from 'bun:test'
import { basename, dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { branchExists, git, localBranches } from './git-checkout.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit']

const placement = Effect.fnUntraced(function* (
  suggest?: ProjectNameSuggestion,
  beforeInstructions?: (cwd: string) => Effect.Effect<void>,
) {
  const { directory, database, cwd: project } = yield* threadProject
  const root = join(directory, 'worktrees')
  const catalog = threadCatalogLayer(database)
  const provider = scriptedProvider([])
  const execution = threadExecutionLayer(database, () => provider.layer)

  const fs = yield* FileSystem.FileSystem
  const realRoot = join(yield* fs.realPath(directory), 'worktrees')

  const files = Layer.succeed(FileSystem.FileSystem, {
    ...fs,
    readFileString: (path, encoding) =>
      beforeInstructions && dirname(dirname(path)) === realRoot && basename(path) === 'AGENTS.md'
        ? beforeInstructions(join(root, basename(dirname(path)))).pipe(
            Effect.andThen(fs.readFileString(path, encoding)),
          )
        : fs.readFileString(path, encoding),
  })

  const services = yield* Layer.build(
    threadCreationLayer(
      () => provider.layer,
      () => root,
      directory,
      suggest,
    ).pipe(
      Layer.provide([execution, worktreeReclaimLayer(() => root)]),
      Layer.provide(files),
      Layer.provide(catalog),
      Layer.provide(BunServices.layer),
    ),
  )

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Seed'])

  yield* ThreadCatalog.use((threads) => threads.addProject(project)).pipe(Effect.provide(catalog))

  const request = {
    project,
    inputId: InputId.make('new-worktree'),
    text: 'Fix login',
    checkout: { _tag: 'NewWorktree', base: 'selected' } as const,
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  }

  return { fs, catalog, project, root, request, creation: Context.get(services, ThreadCreation) }
})

test('rejects a tag-only base before naming and rechecks a local base after naming', async () => {
  await run(
    Effect.gen(function* () {
      const prompts: Array<string> = []

      const { project, request, creation } = yield* placement((cwd, { text }) => {
        prompts.push(text)

        return git(cwd, ['branch', '-D', 'selected']).pipe(Effect.orDie, Effect.as('fix/login'))
      })

      yield* git(project, ['tag', 'selected'])

      const create = creation.create(request).pipe(Effect.flip)

      expect((yield* create).reason).toBe('InvalidSettings')
      expect(prompts).toEqual([])

      yield* git(project, ['branch', 'selected'])

      expect((yield* create).reason).toBe('InvalidSettings')
      expect(prompts).toEqual(['Fix login'])
      expect(yield* localBranches(project)).toEqual(['main'])
    }),
  )
})

test('releases the exact name and path for retry after unreadable project instructions', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, creation, request, project, root } = yield* placement()
      const checkout = { ...request.checkout, base: 'main', name: 'Fix/Login' }

      yield* fs.makeDirectory(join(project, 'AGENTS.md'))

      yield* fs.writeFileString(join(project, 'AGENTS.md', 'tracked'), '')

      yield* git(project, ['add', 'AGENTS.md'])

      yield* git(project, [...commit, '-m', 'Unreadable instructions'])

      const create = creation.create({ ...request, checkout })

      expect((yield* create.pipe(Effect.flip)).reason).toBe('InvalidSettings')
      expect(yield* fs.readDirectory(root)).toEqual([])
      expect(yield* localBranches(project)).toEqual(['main'])

      yield* git(project, ['rm', '-r', 'AGENTS.md'])

      yield* git(project, [...commit, '-m', 'Remove invalid instructions'])

      yield* create

      expect(yield* git(join(root, 'fix-login'), ['symbolic-ref', 'HEAD'])).toBe(
        'refs/heads/Fix/Login',
      )
    }),
  )
})

const pausedPlacement = Effect.gen(function* () {
  const entered = yield* Deferred.make<string>()

  const scenario = yield* placement(undefined, (cwd) =>
    Deferred.succeed(entered, cwd).pipe(Effect.andThen(Effect.never)),
  )

  const { request, creation } = scenario
  const ref = 'refs/heads/Fix/Login'
  const checkout = { ...request.checkout, base: 'main', name: 'Fix/Login' }
  const fiber = yield* creation.create({ ...request, checkout }).pipe(Effect.forkChild)

  const path = yield* Deferred.await(entered)

  return { ...scenario, path, ref, interrupt: Fiber.interrupt(fiber) }
})

test('interruption before catalog ownership releases the allocation', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, interrupt } = yield* pausedPlacement

      yield* interrupt

      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* localBranches(project)).toEqual(['main'])
    }),
  )
})

test('interruption preserves a new catalog owner of the allocated path', async () => {
  await run(
    Effect.gen(function* () {
      const { catalog, path, project, interrupt, ref } = yield* pausedPlacement

      yield* ThreadCatalog.use((threads) =>
        threads.create({
          cwd: path,
          project,
          systemPrompt: '',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(catalog))

      yield* interrupt

      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe(ref)
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('locked')
    }),
  )
})

test('rollback keeps even ignored files in the allocated checkout', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, interrupt } = yield* pausedPlacement

      yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'notes.local\n')

      yield* fs.writeFileString(join(path, 'notes.local'), 'Keep these notes')

      yield* interrupt

      expect(yield* fs.readFileString(join(path, 'notes.local'))).toBe('Keep these notes')
      expect(yield* branchExists(project, 'Fix/Login')).toBe(true)
    }),
  )
})

test('rollback preserves a new commit on the allocated branch', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, ref, interrupt } = yield* pausedPlacement

      yield* git(path, [...commit, '--allow-empty', '-m', 'Keep this commit'])

      yield* interrupt

      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* git(project, ['log', '-1', '--format=%s', ref])).toBe('Keep this commit')
    }),
  )
})

test('rollback leaves a replacement ref alone even at the original commit', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, ref, interrupt } = yield* pausedPlacement

      yield* git(project, ['update-ref', '-d', ref])

      yield* git(project, ['update-ref', '-m', 'replacement', ref, 'main'])

      yield* interrupt

      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* git(project, ['reflog', 'show', '-1', '--format=%gs', ref])).toBe('replacement')
    }),
  )
})

test('rollback leaves a moved checkout and the replacement at its old path alone', async () => {
  await run(
    Effect.gen(function* () {
      const { path, project, ref, root, interrupt } = yield* pausedPlacement
      const moved = join(root, 'moved')

      yield* git(project, ['worktree', 'unlock', path])

      yield* git(project, ['worktree', 'move', path, moved])

      yield* git(project, [
        'worktree',
        'add',
        '--detach',
        '--lock',
        '--reason',
        'personal',
        path,
        'main',
      ])

      yield* interrupt

      expect(yield* git(moved, ['symbolic-ref', 'HEAD'])).toBe(ref)
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).toContain('locked personal')
    }),
  )
})
