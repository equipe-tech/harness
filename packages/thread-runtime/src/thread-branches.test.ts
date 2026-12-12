import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer, Option } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'

const thread = {
  cwd: '/worktree',
  project: '/project',
  systemPrompt: '',
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
} as const

const automaticBranch = { branch: 'harness/initial', head: 'abc', token: 'first' }

const database = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()

  return join(directory, 'threads.sqlite')
})

test('keeps renamed branch ownership after thread deletion until explicitly forgotten', async () => {
  const result = await Effect.gen(function* () {
    const filename = yield* database
    const layer = threadCatalogLayer(filename)

    const owner = yield* ThreadCatalog.use((catalog) =>
      catalog.create({ ...thread, automaticBranch }),
    ).pipe(Effect.provide(layer))

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(yield* Layer.build(layer)))

    const visitor = yield* catalog.create(thread)

    yield* catalog.branches.rename('/worktree', 'first', 'fix/login')

    yield* catalog.deletions.remove(visitor, [{ id: visitor, sequence: 0 }], null)

    yield* catalog.deletions.remove(owner, [{ id: owner, sequence: 0 }], null)

    const retained = yield* catalog.branches.find('/worktree')

    yield* catalog.branches.forget('/worktree')

    return { owner, retained, forgotten: yield* catalog.branches.find('/worktree') }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.retained).toEqual(
    Option.some({
      path: '/worktree',
      project: '/project',
      owner: result.owner,
      branch: 'fix/login',
      head: 'abc',
      token: 'first',
    }),
  )

  expect(result.forgotten).toEqual(Option.none())
})

test('replaces stale ownership on path reuse and refuses renames without a matching path and token', async () => {
  const result = await Effect.gen(function* () {
    const filename = yield* database
    const layer = threadCatalogLayer(filename)

    yield* ThreadCatalog.use((catalog) => catalog.projects).pipe(Effect.provide(layer))

    using db = new Database(filename)

    db.run('DROP TABLE automatic_branches')

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(yield* Layer.build(layer)))
    const first = yield* catalog.create({ ...thread, automaticBranch })

    yield* catalog.deletions.remove(first, [{ id: first, sequence: 0 }], null)

    const owner = yield* catalog.create({
      ...thread,
      project: '/next',
      automaticBranch: { branch: 'harness/next', head: 'def', token: 'second' },
    })

    const stale = yield* catalog.branches.rename('/worktree', 'first', 'late').pipe(Effect.flip)
    const missing = yield* catalog.branches.rename('/other', 'second', 'wrong').pipe(Effect.flip)

    return { owner, stale, missing, current: yield* catalog.branches.find('/worktree') }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.stale).toMatchObject({ _tag: 'ThreadCatalogError', operation: 'update' })
  expect(result.missing).toMatchObject({ _tag: 'ThreadCatalogError', operation: 'update' })

  expect(result.current).toEqual(
    Option.some({
      path: '/worktree',
      project: '/next',
      owner: result.owner,
      branch: 'harness/next',
      head: 'def',
      token: 'second',
    }),
  )
})

test('rolls back thread creation when SQLite rejects branch ownership', async () => {
  const result = await Effect.gen(function* () {
    const filename = yield* database
    const context = yield* Layer.build(threadCatalogLayer(filename))
    const catalog = yield* ThreadCatalog.pipe(Effect.provide(context))
    const origin = InputId.make('request')
    using db = new Database(filename)

    db.run(`CREATE TRIGGER refuse_ownership BEFORE INSERT ON automatic_branches
      BEGIN SELECT RAISE(ABORT, 'refused'); END`)

    const error = yield* catalog.create({ ...thread, origin, automaticBranch }).pipe(Effect.flip)

    return { error, created: yield* catalog.createdBy(origin) }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(result.error).toMatchObject({ _tag: 'ThreadCatalogError', operation: 'create' })
  expect(result.created).toEqual(Option.none())
})
