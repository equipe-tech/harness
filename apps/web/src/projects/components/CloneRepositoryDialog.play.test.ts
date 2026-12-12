import { expect, test } from 'bun:test'

import type { CloneRepository, GitHubRepository } from '@harness/contracts/github-repositories'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { ProjectDialogEvents } from '../project-dialog.ts'
import { dialog, repositories, repository } from './CloneRepositoryDialog.test-utils.ts'
import { button, run } from './project-dialog-play.test-utils.ts'

const search = HtmlLocator.role('textbox', { name: 'Search repositories' })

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

test('retries a free destination only after the original GitHub login returns', async () => {
  const requests: Array<CloneRepository> = []
  const inspected: Array<string> = []
  let login = 'ana'

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          (request) => {
            requests.push(request)

            return Stream.fail(new WorkspaceError({ reason: 'InvalidAccount' }))
          },
          inspected,
          Effect.succeed([repository('team', 'ledger')]),
          () => false,
          () => login,
        ),
        {},
      )

      login = 'ben'

      yield* play.click(button('Clone and add project'))

      yield* play.expect(button('Try again')).toBeDisabled()

      expect(inspected).toEqual(['~/Workspaces/ledger', '~/Workspaces/ledger'])

      play.root.send({ _tag: 'RetriedClone' })

      expect(requests).toHaveLength(1)

      login = 'ana'

      play.root.send({ _tag: 'RequestedRefresh' })

      yield* play.click(button('Try again'))
    }),
  )

  expect(requests).toEqual([
    { login: 'ana', owner: 'team', name: 'ledger', path: '~/Workspaces/ledger' },
    { login: 'ana', owner: 'team', name: 'ledger', path: '~/Workspaces/ledger' },
  ])
})

test('blocks a retry until a fresh inspection confirms the leftover folder is gone', async () => {
  const started: Array<string> = []
  let occupied: boolean | Effect.Effect<boolean> = false

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          ({ path }) => {
            started.push(path)

            occupied = true

            return Stream.make({ _tag: 'Failed', message: 'Stopped', left: true })
          },
          [],
          Effect.succeed(repositories),
          () => occupied,
        ),
        {},
      )

      yield* play.click(button('Clone and add project'))

      yield* play.expect(button('Try again')).toBeDisabled()

      play.root.send({ _tag: 'RetriedClone' })

      yield* play.expect(HtmlLocator.role('alert')).toHaveCount(1)

      const inspection = yield* Deferred.make<boolean>()

      occupied = Deferred.await(inspection)

      yield* play.click(button('Recheck folder'))

      yield* play.expect(button('Try again')).toBeDisabled()

      play.root.send({ _tag: 'RetriedClone' })

      expect(started).toEqual(['~/Workspaces/ledger'])

      yield* Deferred.succeed(inspection, false)

      yield* play.click(button('Try again'))
    }),
  )

  expect(started).toEqual(['~/Workspaces/ledger', '~/Workspaces/ledger'])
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
