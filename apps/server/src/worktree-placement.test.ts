import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git, localBranches } from './git-checkout.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const placement = Effect.fnUntraced(function* (suggest?: ProjectNameSuggestion) {
  const { directory, database, cwd: project } = yield* threadProject
  const root = join(directory, 'worktrees')
  const catalog = threadCatalogLayer(database)
  const provider = scriptedProvider([])
  const execution = threadExecutionLayer(database, () => provider.layer)

  const services = yield* Layer.build(
    threadCreationLayer(
      () => provider.layer,
      () => root,
      directory,
      suggest,
    ).pipe(
      Layer.provide([execution, worktreeReclaimLayer(() => root)]),
      Layer.provide(catalog),
      Layer.provide(BunServices.layer),
    ),
  )

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Seed',
  ])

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

  return { project, root, request, creation: Context.get(services, ThreadCreation) }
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
