import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { selection, setup } from './attachments.fixture.ts'
import { git } from './git-checkout.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit']

const scenario = Effect.gen(function* () {
  const { fs, rpc, id, directory, threads, worktrees } = yield* setup()
  const current = { _tag: 'Current' } as const

  yield* Effect.forEach(['.git', 'src/dossier', 'wide'], (path) =>
    fs.makeDirectory(join(directory, path), { recursive: true }),
  )

  yield* fs.writeFileString(join(directory, '.gitignore'), 'quote-cache.ts\n')

  yield* Effect.forEach(
    [
      'quote-cache.ts',
      'src/dossier/quote-draft.ts',
      ...Array.from({ length: 60 }, (_, index) => `wide/row-${index}.log`),
    ],
    (path) => fs.writeFileString(join(directory, path), ''),
  )

  const search = (scope: Parameters<typeof rpc.SearchFiles>[0]['scope'], query: string) =>
    rpc.SearchFiles({ scope, query })

  const project = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-mention-repo-' }),
  )

  const committed = (path: string, message: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(join(project, path), '')

      yield* git(project, ['add', path])

      yield* git(project, [...commit, '--quiet', '--message', message])
    })

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* committed('main-only.ts', 'Main')

  yield* git(project, ['switch', '--quiet', '--create', 'feature'])

  yield* git(project, ['rm', '--quiet', 'main-only.ts'])

  yield* committed('feature-only.ts', 'Feature')

  yield* git(project, ['switch', '--quiet', 'main'])

  const linked = join(worktrees(project), 'linked')
  const stray = join(worktrees(project), 'stray')

  yield* git(project, ['worktree', 'add', '--quiet', '-b', 'linked', linked, 'main'])

  yield* fs.makeDirectory(stray, { recursive: true })

  yield* Effect.forEach([join(linked, 'linked-only.ts'), join(stray, 'stray-only.ts')], (path) =>
    fs.writeFileString(path, ''),
  )

  yield* threads.addProject(project)

  const thread = (cwd: string) =>
    threads.create({ ...selection, cwd, project, systemPrompt: 'Fixture' })

  const linkedThread = yield* thread(linked)
  const strayThread = yield* thread(stray)
  const inProject = (checkout: Checkout) => ({ _tag: 'NewChat' as const, project, checkout })

  return {
    thread: yield* search({ _tag: 'Thread', id }, 'quote'),
    newChat: yield* search(
      { _tag: 'NewChat', project: directory, checkout: current },
      'qoute-draft',
    ),
    wide: yield* search({ _tag: 'Thread', id }, 'row-'),
    checkouts: yield* Effect.all([
      search(inProject({ _tag: 'Current' }), 'only'),
      search(inProject({ _tag: 'Branch', branch: 'feature' }), 'only'),
      search(inProject({ _tag: 'NewWorktree', base: 'feature' }), 'only'),
      search(inProject({ _tag: 'Worktree', path: linked }), 'only'),
      search({ _tag: 'Thread', id: linkedThread }, 'only'),
    ]),
    rejected: yield* Effect.all({
      unknownThread: search({ _tag: 'Thread', id: ThreadId.make('missing') }, '').pipe(Effect.flip),
      unlistedProject: search(
        { _tag: 'NewChat', project: join(directory, 'src'), checkout: current },
        '',
      ).pipe(Effect.flip),
      unknownWorktree: search(
        {
          _tag: 'NewChat',
          project: directory,
          checkout: { _tag: 'Worktree', path: join(directory, 'src') },
        },
        '',
      ).pipe(Effect.flip),
      unknownBranch: search(inProject({ _tag: 'Branch', branch: 'missing' }), '').pipe(Effect.flip),
      strayThread: search({ _tag: 'Thread', id: strayThread }, '').pipe(Effect.flip),
    }),
  }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(scenario)
})

test('searches the thread directory with its ignore rules and ranks fuzzy names', () => {
  expect(observed.thread).toEqual(['src/dossier/quote-draft.ts'])
  expect(observed.newChat).toEqual(['src/dossier/quote-draft.ts'])
})

test('searches the checkout that the new chat or the thread will use', () => {
  expect(observed.checkouts).toEqual([
    ['main-only.ts'],
    ['feature-only.ts'],
    ['feature-only.ts'],
    ['linked-only.ts', 'main-only.ts'],
    ['linked-only.ts', 'main-only.ts'],
  ])
})

test('caps the result at 50 paths', () => {
  expect(observed.wide).toHaveLength(50)
})

test('rejects a directory that the server does not select', () => {
  expect(Object.values(observed.rejected).map(({ reason }) => reason)).toEqual(
    Array.from({ length: 5 }, () => 'NotFound'),
  )
})
