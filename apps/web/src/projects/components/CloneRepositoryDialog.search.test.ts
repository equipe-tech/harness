import { expect, test } from 'bun:test'

import type {
  CloneRepository,
  GitHubRepositoryList,
  GitHubRepositoryQuery,
} from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { button } from '../../button-locator.fixture.ts'
import { dialog, repositories, repository } from './CloneRepositoryDialog.test-utils.ts'
import { run } from './project-dialog-play.test-utils.ts'

const search = HtmlLocator.role('textbox', { name: 'Search repositories' })
const ledger = repository('ana', 'ledger')
const atlas = repository('team', 'atlas')

const recordedDialog = (
  reads: Array<GitHubRepositoryQuery>,
  reply: (query: GitHubRepositoryQuery) => Omit<GitHubRepositoryList, 'listedAt'>,
) =>
  dialog(
    () => Stream.never,
    [],
    (query) => {
      reads.push(query)

      return Effect.succeed({ listedAt: 123, ...reply(query) })
    },
  )

test('keeps the selected destination across overlapping pages and stops at the last page', async () => {
  const reads: Array<GitHubRepositoryQuery> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        recordedDialog(reads, ({ page }) => ({
          repositories: page === 1 ? [ledger] : [ledger, atlas],
          hasMore: page === 1,
        })),
        {},
      )

      const path = HtmlLocator.role('textbox', { name: 'Clone to' })

      yield* play.type(path, '/work/ledger')

      yield* play.click(button('Load more'))

      yield* play.expect(Locator.text('ledger')).toHaveCount(1)

      yield* play.expect(Locator.text('atlas')).toHaveCount(1)

      yield* play.expect(path).toHaveValue('/work/ledger')

      yield* play.expect(button('Load more')).toHaveCount(0)
    }),
  )

  expect(reads).toEqual([
    { login: 'ana', page: 1, search: '' },
    { login: 'ana', page: 2, search: '' },
  ])
})

test('filters immediately, debounces remote search and ignores its late reply after a pasted URL', async () => {
  const reads: Array<string> = []
  const clones: Array<CloneRepository> = []

  await run(
    Effect.gen(function* () {
      const late = yield* Deferred.make<void>()

      const play = yield* HtmlPlay.make(
        dialog(
          (request) => {
            clones.push(request)

            return Stream.never
          },
          [],
          (query) => {
            reads.push(query.search)

            if (query.search === 'old') {
              return Deferred.await(late).pipe(
                Effect.as({ listedAt: 123, repositories: [repository('old', 'atlas')] }),
              )
            }

            return Effect.succeed({
              listedAt: 123,
              repositories: query.search === '' ? [ledger] : [atlas],
            })
          },
        ),
        {},
      )

      yield* play.type(search, 'led')

      yield* play.expect(Locator.text('ledger')).toHaveCount(1)

      yield* play.type(search, 'old')

      yield* play.expect(Locator.text('ledger')).toHaveCount(0)

      expect(reads).toEqual([''])

      yield* TestClock.adjust('300 millis')

      yield* play.type(search, 'https://github.com/team/atlas.git')

      yield* Deferred.succeed(late, undefined)

      yield* play.keydown(search, 'Enter')

      expect(clones).toEqual([])

      yield* TestClock.adjust('300 millis')

      yield* play.keydown(search, 'Enter')
    }),
  )

  expect(reads).toEqual(['', 'old', 'team/atlas'])

  expect(clones).toEqual([
    { login: 'ana', owner: 'team', name: 'atlas', path: '~/Workspaces/atlas' },
  ])
})

test('searches within an organization that has no recent repositories', async () => {
  const reads: Array<GitHubRepositoryQuery> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        recordedDialog(reads, ({ owner }) => ({
          repositories: owner === undefined ? [ledger] : [repository('beyond-page-one', 'archive')],
        })),
        {},
      )

      yield* play.click(HtmlLocator.role('combobox', { name: 'Account' }))

      yield* play.click(HtmlLocator.role('option', { name: 'beyond-page-one' }))

      yield* TestClock.adjust('300 millis')

      yield* play.expect(Locator.text('archive')).toHaveCount(1)

      yield* play.expect(Locator.text('ledger')).toHaveCount(0)
    }),
  )

  expect(reads).toEqual([
    { login: 'ana', page: 1, search: '' },
    { login: 'ana', page: 1, search: '', owner: 'beyond-page-one' },
  ])
})

test('retries only the failed page without losing earlier rows or the edited destination', async () => {
  const pages: Array<number> = []

  await run(
    Effect.gen(function* () {
      const retry = yield* Deferred.make<void>()
      let failed = false

      const play = yield* HtmlPlay.make(
        dialog(
          () => Stream.never,
          [],
          ({ page }) => {
            pages.push(page)

            if (page === 1) {
              return Effect.succeed({ listedAt: 123, repositories: [ledger], hasMore: true })
            }

            if (!failed) {
              failed = true

              return Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
            }

            return Deferred.await(retry).pipe(
              Effect.as({ listedAt: 124, repositories: [atlas], hasMore: false }),
            )
          },
        ),
        {},
      )

      const path = HtmlLocator.role('textbox', { name: 'Clone to' })

      yield* play.type(path, '/work/custom')

      yield* play.click(button('Load more'))

      yield* play.expect(Locator.text('Could not load more results.')).toHaveCount(1)

      yield* play.click(button('Retry'))

      yield* play.expect(path).toHaveValue('/work/custom')

      yield* play.expect(Locator.text('ledger')).toHaveCount(1)

      yield* Deferred.succeed(retry, undefined)

      yield* play.expect(Locator.text('atlas')).toHaveCount(1)

      yield* play.expect(path).toHaveValue('/work/custom')

      yield* play.expect(button('Load more')).toHaveCount(0)
    }),
  )

  expect(pages).toEqual([1, 2, 2])
})

test('keeps the second search page and selected destination on an equivalent edit', async () => {
  const clones: Array<CloneRepository> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          (request) => {
            clones.push(request)

            return Stream.never
          },
          [],
          ({ search, page }) =>
            Effect.succeed({
              listedAt: 123,
              repositories:
                search === '' ? [ledger] : [page === 1 ? repository('ana', 'atlas-docs') : atlas],
              hasMore: page === 1,
            }),
        ),
        {},
      )

      yield* play.type(search, 'atlas')

      yield* TestClock.adjust('300 millis')

      yield* play.click(button('Load more'))

      yield* TestClock.adjust('300 millis')

      yield* play.keydown(search, 'ArrowDown')

      yield* play.type(HtmlLocator.role('textbox', { name: 'Clone to' }), '/work/custom')

      yield* TestClock.adjust('100 millis')

      yield* play.type(search, 'ATLAS ')

      yield* play.keydown(search, 'Enter')
    }),
  )

  expect(clones).toEqual([{ login: 'ana', owner: 'team', name: 'atlas', path: '/work/custom' }])
})

test('preserves a remote-only destination until the new lookup confirms or excludes it', async () => {
  const clones: Array<CloneRepository> = []

  await run(
    Effect.gen(function* () {
      const exact = yield* Deferred.make<void>()
      const path = HtmlLocator.role('textbox', { name: 'Clone to' })

      const play = yield* HtmlPlay.make(
        dialog(
          (request) => {
            clones.push(request)

            return Stream.never
          },
          [],
          ({ search }) => {
            if (search === 'team/atlas') {
              return Deferred.await(exact).pipe(Effect.as({ listedAt: 123, repositories: [atlas] }))
            }

            const items =
              search === '' ? [ledger] : search === 'at' ? [repository('other', 'atlas')] : [atlas]

            return Effect.succeed({ listedAt: 123, repositories: items })
          },
        ),
        {},
      )

      yield* play.type(search, 'atlas')

      yield* TestClock.adjust('300 millis')

      yield* play.type(path, '/work/custom')

      yield* play.type(search, 'https://github.com/team/atlas.git')

      yield* TestClock.adjust('300 millis')

      yield* play.keydown(search, 'Enter')

      expect(clones).toEqual([])

      yield* Deferred.succeed(exact, undefined)

      yield* play.expect(path).toHaveValue('/work/custom')

      yield* play.type(search, 'at')

      yield* TestClock.adjust('300 millis')

      yield* play.expect(path).toHaveValue('~/Workspaces/atlas')

      yield* play.type(search, 'team/atlas')

      yield* play.expect(path).toHaveValue('~/Workspaces/atlas')
    }),
  )
})

test('does not open a cached project after the checkout changes its origin', async () => {
  await run(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<boolean>()
      let changed = false

      const play = yield* HtmlPlay.make(
        dialog(
          () => Stream.never,
          [],
          Effect.sync(() => (changed ? [repository('equipe-tech', 'atlas')] : repositories)),
          () => false,
          () => 'ana',
          Deferred.await(checked),
        ),
        {},
      )

      yield* play.click(Locator.text('atlas'))

      yield* play.click(button('Open project'))

      expect(play.root.emitted).toEqual([])

      changed = true

      yield* Deferred.succeed(checked, false)

      yield* play.expect(button('Open project')).toHaveCount(0)

      yield* play
        .expect(HtmlLocator.role('textbox', { name: 'Clone to' }))
        .toHaveValue('~/Workspaces/atlas')

      expect(play.root.emitted).toEqual([])
    }),
  )
})
