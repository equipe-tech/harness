import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { Effect, Layer, Option } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'
import { startProject } from './thread-starts.fixture.ts'

const cwd = '/worktree'
const automaticBranch = { branch: 'harness/initial', head: 'abc', token: 'first' }

test('keeps renamed branch ownership after thread deletion until explicitly forgotten', async () => {
  const result = await Effect.gen(function* () {
    const { filename, thread } = yield* startProject
    const layer = threadCatalogLayer(filename)

    const owner = yield* ThreadCatalog.use((catalog) =>
      catalog.create({ ...thread, cwd, automaticBranch }),
    ).pipe(Effect.provide(layer))

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(yield* Layer.build(layer)))

    const visitor = yield* catalog.create({ ...thread, cwd, origin: undefined })

    yield* catalog.branches.rename('/worktree', 'first', 'fix/login')

    yield* catalog.deletions.remove(visitor, [{ id: visitor, sequence: 0 }], null)

    yield* catalog.deletions.remove(owner, [{ id: owner, sequence: 0 }], null)

    const retained = yield* catalog.branches.find('/worktree')

    yield* catalog.branches.forget('/worktree')

    return { owner, retained, forgotten: yield* catalog.branches.find('/worktree') }
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)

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
    const { filename, thread } = yield* startProject
    const layer = threadCatalogLayer(filename)

    yield* ThreadCatalog.use((catalog) => catalog.projects).pipe(Effect.provide(layer))

    using db = new Database(filename)

    db.run('DROP TABLE automatic_branches')

    const catalog = yield* ThreadCatalog.pipe(Effect.provide(yield* Layer.build(layer)))
    const first = yield* catalog.create({ ...thread, cwd, automaticBranch })

    yield* catalog.deletions.remove(first, [{ id: first, sequence: 0 }], null)

    const owner = yield* catalog.create({
      ...thread,
      cwd,
      origin: undefined,
      project: '/next',
      automaticBranch: { branch: 'harness/next', head: 'def', token: 'second' },
    })

    const stale = yield* catalog.branches.rename('/worktree', 'first', 'late').pipe(Effect.flip)
    const missing = yield* catalog.branches.rename('/other', 'second', 'wrong').pipe(Effect.flip)

    return { owner, stale, missing, current: yield* catalog.branches.find('/worktree') }
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)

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
    const { catalog, filename, thread } = yield* startProject
    using db = new Database(filename)

    db.run(`CREATE TRIGGER refuse_ownership BEFORE INSERT ON automatic_branches
      BEGIN SELECT RAISE(ABORT, 'refused'); END`)

    const error = yield* catalog.create({ ...thread, cwd, automaticBranch }).pipe(Effect.flip)

    return { error, created: yield* catalog.createdBy(thread.origin) }
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise)

  expect(result.error).toMatchObject({ _tag: 'ThreadCatalogError', operation: 'create' })
  expect(result.created).toEqual(Option.none())
})
