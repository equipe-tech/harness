import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

import { createBranch, git } from './git-checkout.ts'
import { threadProject } from './scenario.test-utils.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

export const ownedCheckout = Effect.gen(function* () {
  const { directory, fs, database, cwd: project } = yield* threadProject
  const root = join(yield* fs.realPath(directory), 'worktrees')
  const cwd = join(root, 'owned path')
  const branch = 'fix/answer'
  const token = 'harness-placement-recovery'
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
  const threads = yield* ThreadCatalog.pipe(Effect.provide(catalog))

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, ['config', 'core.hooksPath', '/dev/null'])

  yield* git(project, ['config', 'commit.gpgSign', 'false'])

  yield* fs.writeFileString(join(project, 'file'), 'initial')

  yield* git(project, ['add', '--force', 'file'])

  yield* git(project, [...commit, '-m', 'Seed'])

  const head = yield* git(project, ['rev-parse', 'HEAD'])

  yield* createBranch(project, 'refs/heads/fix/answer', head, token)

  yield* git(project, ['worktree', 'add', cwd, branch])

  const id = yield* threads.create({
    cwd,
    project,
    automaticBranch: { branch, head, token },
    systemPrompt: '',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  })

  const services = yield* Layer.build(
    worktreeReclaimLayer(() => root).pipe(Layer.provide([catalog, BunServices.layer])),
  )

  const reclaim = Layer.succeedContext(services)
  const { recovery } = Context.get(services, WorktreeReclaim)

  return {
    directory,
    fs,
    database,
    project,
    cwd,
    root,
    catalog,
    threads,
    id,
    head,
    reclaim,
    recovery,
  }
})
