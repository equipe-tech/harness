import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { setup } from './attachments.fixture.ts'

const scenario = Effect.gen(function* () {
  const { fs, rpc, id, directory } = yield* setup()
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

  return {
    thread: yield* search({ _tag: 'Thread', id }, 'quote'),
    newChat: yield* search(
      { _tag: 'NewChat', project: directory, checkout: current },
      'qoute-draft',
    ),
    wide: yield* search({ _tag: 'Thread', id }, 'row-'),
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

test('caps the result at 50 paths', () => {
  expect(observed.wide).toHaveLength(50)
})

test('rejects a directory that the server does not select', () => {
  expect(Object.values(observed.rejected).map(({ reason }) => reason)).toEqual([
    'NotFound',
    'NotFound',
    'NotFound',
  ])
})
