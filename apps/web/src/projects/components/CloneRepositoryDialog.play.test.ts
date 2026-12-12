import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import type {
  CloneProgress,
  CloneRepository,
  GitHubRepository,
} from '@harness/contracts/github-repositories'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubRepositories } from '../../queries/ListGitHubRepositories.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { RefreshGitHub, StartClone } from '../clone-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { CloneRepositoryDialogNoDeps } from './CloneRepositoryDialog.ts'
import { button, run } from './project-dialog-play.test-utils.ts'

const listedAt = Date.UTC(2026, 11, 9, 12)

const repository = (
  owner: string,
  name: string,
  project: GitHubRepository['project'] = null,
): GitHubRepository => ({
  owner,
  name,
  private: true,
  language: 'TypeScript',
  pushedAt: listedAt - 2 * 60 * 60 * 1000,
  project,
})

const repositories = [
  repository('ana', 'ledger'),
  repository('equipe-tech', 'atlas', {
    name: 'atlas',
    path: '/home/ana/Workspaces/atlas',
    shown: '~/Workspaces/atlas',
  }),
  repository('equipe-tech', 'taken'),
]

const search = HtmlLocator.role('textbox', { name: 'Search repositories' })

const dialog = (
  clone: (request: CloneRepository) => Stream.Stream<CloneProgress>,
  inspected: Array<string> = [],
  listed: Effect.Effect<ReadonlyArray<GitHubRepository>> = Effect.succeed(repositories),
  exists: (path: string) => boolean = (path) => path.endsWith('/taken'),
) =>
  CloneRepositoryDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetGitHubStatus.toLayer(
          Effect.succeed(() =>
            Effect.succeed(GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })),
          ),
        ),
        GetProjectDefaults.toLayer(
          Effect.succeed(() => Effect.succeed({ host: 'studio', folder: '~/Workspaces' })),
        ),
        ListGitHubRepositories.toLayer(
          Effect.succeed(() => Effect.map(listed, (items) => ({ listedAt, repositories: items }))),
        ),
        InspectProjectTarget.toLayer(
          Effect.succeed(({ path }) => {
            inspected.push(path)

            return path.endsWith('/pending')
              ? Effect.never
              : Effect.succeed({ shown: path, exists: exists(path) })
          }),
        ),
        ConnectGitHub.toLayer(Effect.succeed(() => Stream.never)),
        StartClone.toLayer(Effect.succeed(clone)),
        RefreshGitHub.layer,
      ),
    ),
  )

test('neither opens a stale project nor substitutes the first repository after refresh', async () => {
  const requests: Array<CloneRepository> = []

  await run(
    Effect.gen(function* () {
      const fresh = yield* Deferred.make<ReadonlyArray<GitHubRepository>>()
      let refreshing = false

      const play = yield* HtmlPlay.make(
        dialog(
          (request) => {
            requests.push(request)

            return Stream.never
          },
          [],
          Effect.suspend(() => (refreshing ? Deferred.await(fresh) : Effect.succeed(repositories))),
        ),
        {},
      )

      yield* play.click(Locator.text('atlas'))

      yield* play.expect(button('Open project')).toHaveCount(1)

      refreshing = true

      play.root.send({ _tag: 'RequestedRefresh' })

      yield* play.keydown(search, 'Enter')

      yield* play.expect(HtmlLocator.role('option')).toHaveCount(0)

      yield* Deferred.succeed(fresh, [repository('ana', 'ledger')])

      yield* play.expect(Locator.text('ledger')).toHaveCount(1)

      yield* TestClock.adjust('1 second')

      yield* play.keydown(search, 'Enter')

      expect(play.root.emitted).toEqual([])
      expect(requests).toEqual([])
    }),
  )
})

test('keeps a bounded list and an active option past the initial rows and after filtering', async () => {
  const many = Array.from({ length: 1000 }, (_, index) => repository('ana', `repo${index}`))
  const inspected: Array<string> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(() => Stream.never, inspected, Effect.succeed(many)),
        {},
      )

      yield* play.expect(Locator.text('repo999')).toHaveCount(0)

      for (let step = 0; step < 20; step++) {
        yield* play.keydown(search, 'ArrowDown')
      }

      const active = HtmlLocator.role('option', { name: /repo20/u })

      yield* play.expect(search).toHaveAttribute('aria-activedescendant', 'clone-repository-20')

      yield* play.expect(active).toHaveAttribute('id', 'clone-repository-20')

      yield* play.expect(active).toHaveAttribute('aria-selected', 'true')

      yield* play.expect(active).toHaveAttribute('aria-posinset', '21')

      yield* play.expect(active).toHaveAttribute('aria-setsize', '1000')

      yield* play.type(search, 'repo98')

      expect(inspected.at(-1)).toBe('~/Workspaces/repo98')

      yield* play.expect(search).toHaveAttribute('aria-activedescendant', 'clone-repository-0')

      yield* play.click(Locator.text('repo982'))

      expect(inspected.at(-1)).toBe('~/Workspaces/repo982')

      yield* play.expect(search).toHaveAttribute('aria-activedescendant', 'clone-repository-3')
    }),
  )
})

test('checks the last typed clone path and keeps it when reselecting the same repository', async () => {
  const inspected: Array<string> = []
  const requests: Array<CloneRepository> = []
  const destination = HtmlLocator.role('textbox', { name: 'Clone to' })

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog((request) => {
          requests.push(request)

          return Stream.never
        }, inspected),
        {},
      )

      yield* play.type(destination, '/work/l')

      yield* play.type(destination, '/work/ledger')

      yield* play.keydown(search, 'Enter')

      expect(requests).toEqual([])

      yield* play.click(Locator.text('ledger'))

      yield* play.expect(destination).toHaveValue('/work/ledger')

      yield* TestClock.adjust('80 millis')

      yield* play.keydown(search, 'Enter')
    }),
  )

  expect(inspected).toEqual(['~/Workspaces/ledger', '/work/ledger'])
  expect(requests).toEqual([{ login: 'ana', name: 'ledger', owner: 'ana', path: '/work/ledger' }])
})

test('does not reuse the old inspection when an edited path is restored during debounce', async () => {
  const destination = HtmlLocator.role('textbox', { name: 'Clone to' })
  const inspected: Array<string> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(() => Stream.never, inspected),
        {},
      )

      yield* play.type(destination, '/work/ledger')

      yield* TestClock.adjust('80 millis')

      yield* play.type(destination, '/work/ledger2')

      yield* play.type(destination, '/work/ledger')

      yield* play.expect(button('Clone and add project')).toBeDisabled()

      yield* TestClock.adjust('80 millis')

      expect(inspected).toEqual(['~/Workspaces/ledger', '/work/ledger', '/work/ledger'])
    }),
  )
})

test('hides the selected organization while refreshing and after access is lost', async () => {
  await run(
    Effect.gen(function* () {
      const fresh = yield* Deferred.make<ReadonlyArray<GitHubRepository>>()
      let refreshing = false

      const play = yield* HtmlPlay.make(
        dialog(
          () => Stream.never,
          [],
          Effect.suspend(() => (refreshing ? Deferred.await(fresh) : Effect.succeed(repositories))),
        ),
        {},
      )

      const filter = HtmlLocator.role('combobox', { name: 'Account' })

      yield* play.click(filter)

      yield* play.click(HtmlLocator.role('option', { name: 'equipe-tech' }))

      yield* play.expect(filter).toHaveText('equipe-tech')

      refreshing = true

      play.root.send({ _tag: 'RequestedRefresh' })

      yield* play.expect(filter).toHaveText('Choose account')

      yield* Deferred.succeed(fresh, [repository('ana', 'ledger')])

      yield* play.expect(filter).toHaveText('Choose account')

      yield* play.click(filter)

      yield* play.click(HtmlLocator.role('option', { name: 'All accounts' }))

      yield* play.expect(Locator.text('ledger')).toHaveCount(1)
    }),
  )
})

test('clones the selected repository into the default folder and reports the added project', async () => {
  const requests: Array<CloneRepository> = []

  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog((request) => {
          requests.push(request)

          return Stream.make(
            {
              _tag: 'Cloning',
              phase: 'Receiving objects',
              percent: 64,
              done: 8412,
              total: 13_140,
            },
            {
              _tag: 'Added',
              project: { name: 'ledger', path: '/home/ana/Workspaces/ledger' },
            },
          ).pipe(Stream.concat(Stream.never))
        }),
        {},
      )

      yield* play
        .expect(HtmlLocator.role('textbox', { name: 'Clone to' }))
        .toHaveValue('~/Workspaces/ledger')

      yield* play.click(button('Clone and add project'))

      return play.root.emitted
    }),
  )

  expect(requests).toEqual([
    { login: 'ana', owner: 'ana', name: 'ledger', path: '~/Workspaces/ledger' },
  ])

  expect(emitted).toEqual([
    ProjectDialogEvents.Added({
      project: { name: 'ledger', path: '/home/ana/Workspaces/ledger' },
    }),
  ])
})

test('blocks a retry when the failed clone left a folder behind', async () => {
  const started: Array<string> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          ({ path }) => {
            started.push(path)

            return Stream.make({ _tag: 'Failed', message: 'Stopped', left: true })
          },
          [],
          Effect.succeed(repositories),
          (path) => started.includes(path),
        ),
        {},
      )

      yield* play.click(button('Clone and add project'))

      yield* play.expect(button('Try again')).toBeDisabled()

      play.root.send({ _tag: 'RetriedClone' })

      yield* play.expect(HtmlLocator.role('alert')).toHaveCount(1)
    }),
  )

  expect(started).toEqual(['~/Workspaces/ledger'])
})

test('shows clone progress and stops the clone stream when the clone is cancelled', async () => {
  let stopped = false

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(() =>
          Stream.make({
            _tag: 'Cloning' as const,
            phase: 'Receiving objects',
            percent: 64,
            done: 8412,
            total: 13_140,
          }).pipe(
            Stream.concat(Stream.never),
            Stream.ensuring(
              Effect.sync(() => {
                stopped = true
              }),
            ),
          ),
        ),
        {},
      )

      yield* play.click(button('Clone and add project'))

      yield* play.expect(Locator.text('Receiving objects 64% (8,412/13,140)')).toHaveCount(1)

      yield* play.click(button('Cancel clone'))

      yield* play.expect(search).toHaveCount(1)

      expect(stopped).toBe(true)
    }),
  )
})

test('starts no clone until the edited destination passes inspection', async () => {
  const requests: Array<CloneRepository> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog((request) => {
          requests.push(request)

          return Stream.never
        }),
        {},
      )

      yield* play.type(HtmlLocator.role('textbox', { name: 'Clone to' }), '~/Workspaces/pending')

      yield* TestClock.adjust('1 second')

      yield* play.expect(button('Clone and add project')).toBeDisabled()

      yield* play.keydown(search, 'Enter')
    }),
  )

  expect(requests).toEqual([])
})

test('explains a destination longer than the folder path limit and starts no clone', async () => {
  const requests: Array<CloneRepository> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog((request) => {
          requests.push(request)

          return Stream.never
        }),
        {},
      )

      yield* play.type(HtmlLocator.role('textbox', { name: 'Clone to' }), `~/${'a'.repeat(1023)}`)

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This path is longer than 1,024 characters. Choose a shorter folder.')

      yield* play.expect(button('Clone and add project')).toBeDisabled()

      yield* play.keydown(search, 'Enter')
    }),
  )

  expect(requests).toEqual([])
})

test('opens an added repository and refuses a destination that exists', async () => {
  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(() => Stream.never),
        {},
      )

      yield* play.type(search, 'taken')

      yield* play
        .expect(Locator.text('This folder already exists. Choose another folder or name.'))
        .toHaveCount(1)

      yield* play.expect(button('Clone and add project')).toBeDisabled()

      yield* play.type(search, 'atlas')

      yield* play.expect(Locator.text('~/Workspaces/atlas on studio')).toHaveCount(1)

      yield* play.click(button('Open project'))

      return play.root.emitted
    }),
  )

  expect(emitted).toEqual([
    ProjectDialogEvents.Added({
      project: { name: 'atlas', path: '/home/ana/Workspaces/atlas' },
    }),
  ])
})
