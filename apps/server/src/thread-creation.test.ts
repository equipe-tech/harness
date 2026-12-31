import { beforeAll, expect, test } from 'bun:test'
import { basename, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Layer, Option, Schema, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git, readCheckout } from './git-checkout.ts'
import { localProjectFolders, ProjectFolders } from './project-folders.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { commit } from './worktree-placement.fixture.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-creation-' })
  const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'harness-repo-' }))
  const root = join(directory, 'worktrees')
  const database = join(directory, 'threads.sqlite')

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* fs.writeFileString(join(project, 'note.txt'), 'First version.\n')

  yield* git(project, ['add', 'note.txt'])

  yield* git(project, [...commit, '--quiet', '--message', 'Add note'])

  yield* git(project, ['branch', 'feature'])

  const agents = join(directory, '.agents', 'agents')

  yield* fs.makeDirectory(agents, { recursive: true })

  yield* fs.writeFileString(join(agents, 'explorer.md'), 'Explore.')

  yield* fs.writeFileString(join(agents, 'stale.md'), '---\nmodel: absent\n---\nReview.')

  const provider = scriptedProvider([() => Stream.make(assistantText('Started.'), responseEnded())])

  const catalog = threadCatalogLayer(database)

  const authority = yield* makeThreadAuthority

  const execution = threadExecutionLayer(database, authority, () => provider.layer).pipe(
    Layer.provide(BunServices.layer),
  )

  const services = Layer.mergeAll(
    threadCreationLayer(
      () => provider.layer,
      () => root,
      directory,
    ).pipe(
      Layer.provide([
        catalog,
        execution,
        worktreeReclaimLayer(() => root).pipe(Layer.provide([catalog, BunServices.layer])),
        BunServices.layer,
      ]),
    ),
    localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer])),
    catalog,
    localWorkspace(database, authority),
  )

  return yield* Effect.gen(function* () {
    const folders = yield* ProjectFolders
    const creation = yield* ThreadCreation
    const threads = yield* ThreadCatalog
    const browsed = yield* folders.browse(project)
    const added = yield* folders.add(project)

    const request = {
      inputId: InputId.make('first-input'),
      text: '\n  \nFix the login form\nKeep the copy short.',
      project,
      checkout: { _tag: 'NewWorktree' as const, base: 'main' },
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    }

    const busyBranch = yield* creation
      .create({
        ...request,
        inputId: InputId.make('branch-conflict'),
        checkout: { ...request.checkout, name: 'feature/login' },
      })
      .pipe(Effect.flip)

    const id = yield* creation.create(request)
    const repeated = yield* creation.create(request)
    const stored = Option.getOrThrow(yield* threads.find(id))
    const worktreeCheckout = yield* readCheckout(stored.cwd)
    const checkout = yield* folders.checkout(project)
    const reader = yield* WorkspaceReader
    const listed = yield* reader.readWorkspace()
    const detail = yield* reader.GetThread({ id })

    const unknownAccount = yield* creation
      .create({ ...request, inputId: InputId.make('account-input'), account: 'missing-account' })
      .pipe(Effect.flip)

    yield* fs.writeFileString(join(project, 'note.txt'), 'Unsaved change.\n')

    const dirty = yield* creation
      .create({
        ...request,
        inputId: InputId.make('second-input'),
        checkout: { _tag: 'Branch', branch: 'feature' },
      })
      .pipe(Effect.flip)

    const projectCheckout = yield* readCheckout(project)

    yield* fs.writeFileString(join(project, 'note.txt'), 'First version.\n')

    yield* fs.makeDirectory(join(directory, '.agents', 'AGENTS.md'), { recursive: true })

    const unreadablePersonal = yield* creation
      .create({
        ...request,
        inputId: InputId.make('personal-input'),
        checkout: { _tag: 'Branch', branch: 'feature' },
      })
      .pipe(Effect.flip)

    const checkoutAfterPersonal = yield* readCheckout(project)

    return {
      busyBranch,
      browsed,
      added,
      id,
      repeated,
      stored,
      worktreeCheckout,
      checkout,
      dirty,
      unknownAccount,
      projectCheckout,
      unreadablePersonal,
      checkoutAfterPersonal,
      listed,
      detail,
      root,
      project,
    }
  }).pipe(Effect.provide(services))
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(scenario)
})

test('creates a thread in a new worktree and keeps the project checkout', () => {
  const directory = basename(observed.stored.cwd)
  const worktree = join(observed.root, directory)
  const name = basename(observed.project)

  expect(observed.browsed).toEqual([
    {
      name,
      path: observed.project,
      git: true,
      branch: 'main',
      added: false,
    },
  ])

  expect(observed.unknownAccount).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'InvalidAccount',
  })

  expect(observed.added.path).toBe(observed.project)

  expect(observed.busyBranch).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'BranchNameConflict',
  })

  expect(observed.repeated).toBe(observed.id)
  expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(directory)).toBe(true)
  expect(observed.stored.cwd).toBe(worktree)
  expect(observed.worktreeCheckout).toEqual({ git: true, branch: 'harness/f1f7eee744cf' })

  expect(observed.checkout).toMatchObject({
    current: 'main',
    worktrees: [{ path: worktree, branch: 'harness/f1f7eee744cf' }],
  })

  expect(observed.checkout.branches).toEqual(
    expect.arrayContaining(['main', 'feature', 'harness/f1f7eee744cf']),
  )

  expect(observed.listed.threads).toMatchObject([
    { id: observed.id, project: observed.project, projectName: name },
  ])

  expect(observed.detail).toMatchObject({ branch: 'harness/f1f7eee744cf' })
  expect(observed.stored.systemPrompt).toContain('    <name>explorer</name>\n  </agent>')

  expect(observed.stored.systemPrompt).toContain(
    '    <name>stale</name>\n    <requires_override>model</requires_override>',
  )

  expect(observed.dirty).toMatchObject({ reason: 'UncommittedChanges' })
  expect(observed.projectCheckout).toEqual({ git: true, branch: 'main' })
})

test('rejects an unreadable personal instructions file before it switches the branch', () => {
  expect(observed.unreadablePersonal).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'InvalidSettings',
  })

  expect(observed.checkoutAfterPersonal).toEqual({ git: true, branch: 'main' })
})
