import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import type {
  CloneProgress,
  CloneRepository,
  GitHubRepository,
} from '@harness/contracts/github-repositories'
import { Effect, Layer, Stream } from 'effect'
import type { Scope } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubRepositories } from '../../queries/ListGitHubRepositories.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { RefreshGitHub, StartClone } from '../clone-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { CloneRepositoryDialogNoDeps } from './CloneRepositoryDialog.ts'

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

const button = (name: string) => HtmlLocator.role('button', { name })

const search = HtmlLocator.role('textbox', { name: 'Search repositories' })

const dialog = (clone: (request: CloneRepository) => Stream.Stream<CloneProgress>) =>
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
          Effect.succeed(() => Effect.succeed({ listedAt, repositories })),
        ),
        InspectProjectTarget.toLayer(
          Effect.succeed(({ path }) =>
            path.endsWith('/pending')
              ? Effect.never
              : Effect.succeed({ shown: path, exists: path.endsWith('/taken') }),
          ),
        ),
        ConnectGitHub.toLayer(Effect.succeed(() => Stream.never)),
        StartClone.toLayer(Effect.succeed(clone)),
        RefreshGitHub.layer,
      ),
    ),
  )

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | TestHost.TestHost>) =>
  effect.pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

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

  expect(requests).toEqual([{ owner: 'ana', name: 'ledger', path: '~/Workspaces/ledger' }])

  expect(emitted).toEqual([
    ProjectDialogEvents.Added({
      project: { name: 'ledger', path: '/home/ana/Workspaces/ledger' },
    }),
  ])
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
