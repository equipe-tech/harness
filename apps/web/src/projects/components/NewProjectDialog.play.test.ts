import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import type { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubOrganizations } from '../../queries/ListGitHubOrganizations.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { RefreshGitHub } from '../clone-commands.ts'
import { StartProjectCreation } from '../new-project-commands.ts'
import { AddProject } from '../project-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { NewProjectDialogNoDeps } from './NewProjectDialog.ts'
import { button, run } from './project-dialog-play.test-utils.ts'

const name = HtmlLocator.role('textbox', { name: 'Name' })

const ledger = { name: 'ledger', path: '/home/ana/Workspaces/ledger' }

const folderCreated: ProjectCreation = {
  _tag: 'FolderCreated',
  path: ledger.path,
  shown: '~/Workspaces/ledger',
}

const dialog = (
  status: GitHubStatus | Effect.Effect<GitHubStatus, WorkspaceError>,
  create: (request: CreateProject) => Stream.Stream<ProjectCreation, WorkspaceError>,
  added: Array<string> = [],
  add: Effect.Effect<typeof ledger> = Effect.succeed(ledger),
  inspected: Array<string> = [],
  exists: (path: string) => boolean = (path) => path.endsWith('/taken'),
  organizations: Effect.Effect<ReadonlyArray<string>> = Effect.succeed(['equipe-tech']),
) =>
  NewProjectDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetGitHubStatus.toLayer(
          Effect.succeed(() => (Effect.isEffect(status) ? status : Effect.succeed(status))),
        ),
        GetProjectDefaults.toLayer(
          Effect.succeed(() => Effect.succeed({ host: 'studio', folder: '~/Workspaces' })),
        ),
        ListGitHubOrganizations.toLayer(Effect.succeed(() => organizations)),
        InspectProjectTarget.toLayer(
          Effect.succeed(({ path }) => {
            inspected.push(path)

            return Effect.succeed({ shown: path, exists: exists(path) })
          }),
        ),
        ConnectGitHub.toLayer(Effect.succeed(() => Stream.never)),
        StartProjectCreation.toLayer(Effect.succeed(create)),
        AddProject.toLayer(
          Effect.succeed(({ path }) => {
            added.push(path)

            return add
          }),
        ),
        RefreshGitHub.layer,
      ),
    ),
  )

const signedIn = GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })

test('does not turn a pending GitHub check into a local project on Enter', async () => {
  const requests: Array<CreateProject> = []

  await run(
    Effect.gen(function* () {
      const status = yield* Deferred.make<GitHubStatus>()
      const organizations = yield* Deferred.make<ReadonlyArray<string>>()

      const play = yield* HtmlPlay.make(
        dialog(
          Deferred.await(status),
          (request) => {
            requests.push(request)

            return Stream.never
          },
          [],
          Effect.succeed(ledger),
          [],
          () => false,
          Deferred.await(organizations),
        ),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.keydown(name, 'Enter')

      expect(requests).toEqual([])

      yield* play.expect(button('Create project')).toBeDisabled()

      yield* Deferred.succeed(status, signedIn)

      yield* play.expect(HtmlLocator.role('switch')).toHaveAttribute('aria-checked', 'true')

      yield* play.click(button('Create project'))
    }),
  )

  expect(requests).toEqual([
    {
      name: 'ledger',
      location: '~/Workspaces/',
      github: { login: 'ana', owner: 'ana', visibility: 'Private' },
    },
  ])
})

test('inspects only the settled destination and keeps an explicit local choice', async () => {
  const requests: Array<CreateProject> = []
  const inspected: Array<string> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          signedIn,
          (request) => {
            requests.push(request)

            return Stream.never
          },
          [],
          Effect.succeed(ledger),
          inspected,
        ),
        {},
      )

      yield* play.click(HtmlLocator.role('switch'))

      yield* play.type(name, 'taken')

      yield* TestClock.adjust('1 second')

      yield* play.type(name, 'le')

      yield* play.type(name, 'led')

      yield* play.type(name, 'ledger')

      yield* play.expect(HtmlLocator.role('alert')).toHaveCount(0)

      yield* play.expect(button('Create project')).toBeDisabled()

      yield* TestClock.adjust('1 second')

      yield* play.type(HtmlLocator.role('textbox', { name: 'Location' }), '/work')

      yield* play.keydown(name, 'Enter')

      expect(requests).toEqual([])

      yield* TestClock.adjust('1 second')

      yield* play.keydown(name, 'Enter')
    }),
  )

  expect(inspected).toEqual(['~/Workspaces/taken', '~/Workspaces/ledger', '/work/ledger'])
  expect(requests).toEqual([{ name: 'ledger', location: '/work', github: null }])
})

test('creates the folder and a private repository for the chosen organization, then reports the project once', async () => {
  const requests: Array<CreateProject> = []

  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(signedIn, (request) => {
          requests.push(request)

          return Stream.make(
            folderCreated,
            { _tag: 'GitHubCreated' as const },
            { _tag: 'Added' as const, project: ledger },
          )
        }),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.click(HtmlLocator.role('combobox', { name: 'Owner' }))

      yield* play.click(HtmlLocator.role('option', { name: 'equipe-tech' }))

      yield* play.click(button('Create project'))

      return play.root.emitted
    }),
  )

  expect(requests).toEqual([
    {
      name: 'ledger',
      location: '~/Workspaces/',
      github: { login: 'ana', owner: 'equipe-tech', visibility: 'Private' },
    },
  ])

  expect(emitted).toEqual([ProjectDialogEvents.Added({ project: ledger })])
})

test('refuses a name that already exists in the location', async () => {
  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(signedIn, () => Stream.never),
        {},
      )

      yield* play.type(name, 'taken')

      yield* TestClock.adjust('1 second')

      yield* play
        .expect(Locator.text('~/Workspaces/taken already exists on studio.'))
        .toHaveCount(1)

      yield* play.expect(button('Create project')).toBeDisabled()
    }),
  )
})

test('keeps the local folder as a project when GitHub refuses the repository', async () => {
  const added: Array<string> = []

  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          signedIn,
          () =>
            Stream.make(folderCreated, {
              _tag: 'GitHubFailed' as const,
              reason: 'Taken' as const,
              message: 'Name already exists on this account',
            }),
          added,
        ),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.click(button('Create project'))

      yield* play
        .expect(
          Locator.text(
            'ana/ledger already exists on GitHub. ~/Workspaces/ledger is ready on studio.',
          ),
        )
        .toHaveCount(1)

      yield* play.click(button('Create without GitHub'))

      return play.root.emitted
    }),
  )

  expect(added).toEqual([ledger.path])

  expect(emitted).toEqual([ProjectDialogEvents.Added({ project: ledger })])
})

test('does not reuse a free destination after GitHub refuses the already created folder', async () => {
  const requests: Array<CreateProject> = []
  const inspected: Array<string> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          signedIn,
          (request) => {
            requests.push(request)

            return Stream.make(folderCreated, {
              _tag: 'GitHubFailed' as const,
              reason: 'Taken' as const,
              message: 'Taken',
            })
          },
          [],
          Effect.succeed(ledger),
          inspected,
          (path) => requests.length > 0 && path === '~/Workspaces/ledger',
        ),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.click(button('Create project'))

      yield* play.click(button('Back'))

      yield* play.keydown(name, 'Enter')

      yield* play.expect(button('Create project')).toBeDisabled()

      expect(inspected).toEqual(['~/Workspaces/ledger'])

      yield* TestClock.adjust('1 second')

      yield* play.expect(HtmlLocator.role('alert')).toHaveCount(1)

      expect(inspected).toEqual(['~/Workspaces/ledger', '~/Workspaces/ledger'])

      yield* play.expect(button('Create project')).toBeDisabled()

      yield* play.keydown(name, 'Enter')
    }),
  )

  expect(requests).toEqual([
    {
      name: 'ledger',
      location: '~/Workspaces/',
      github: { login: 'ana', owner: 'ana', visibility: 'Private' },
    },
  ])
})

test('creates a local project and offers GitHub sign-in when gh is signed out', async () => {
  const requests: Array<CreateProject> = []

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(GitHubStatus.cases.SignedOut.make({}), (request) => {
          requests.push(request)

          return Stream.make(folderCreated).pipe(Stream.concat(Stream.never))
        }),
        {},
      )

      yield* play.expect(button('Connect GitHub')).toHaveCount(1)

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.click(button('Create project'))

      yield* play.expect(Locator.text('Create on GitHub')).toHaveCount(0)

      yield* play.expect(Locator.text('Add project')).toHaveCount(1)
    }),
  )

  expect(requests).toEqual([{ name: 'ledger', location: '~/Workspaces/', github: null }])
})

test('adds the created folder again after the catalog write fails, without creating it twice', async () => {
  const requests: Array<CreateProject> = []
  const added: Array<string> = []

  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          GitHubStatus.cases.SignedOut.make({}),
          (request) => {
            requests.push(request)

            return Stream.make(folderCreated).pipe(
              Stream.concat(Stream.fail(new WorkspaceError({ reason: 'Unavailable' }))),
            )
          },
          added,
        ),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.click(button('Create project'))

      yield* play
        .expect(
          Locator.text('~/Workspaces/ledger is ready on studio. Add it as a project to finish.'),
        )
        .toHaveCount(1)

      yield* play.click(button('Add project'))

      return play.root.emitted
    }),
  )

  expect([requests.length, added]).toEqual([1, [ledger.path]])

  expect(emitted).toEqual([ProjectDialogEvents.Added({ project: ledger })])
})

test('locks the refusal recovery while the local project is added', async () => {
  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(
          signedIn,
          () =>
            Stream.make(folderCreated, {
              _tag: 'GitHubFailed' as const,
              reason: 'Unanswered' as const,
              message: 'GitHub did not answer in time.',
            }),
          [],
          Effect.never,
        ),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play.click(button('Create project'))

      yield* play
        .expect(
          Locator.text(
            'GitHub didn’t answer in time, so ana/ledger may exist. Check GitHub before you create it again. ~/Workspaces/ledger is ready on studio.',
          ),
        )
        .toHaveCount(1)

      yield* play.click(button('Add project'))

      yield* play.expect(button('Back')).toBeDisabled()

      yield* play.expect(button('Adding…')).toBeDisabled()

      return play.root.emitted
    }),
  )

  expect(emitted).toEqual([])
})

test('shows a destination over the folder path limit beside the location', async () => {
  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog(signedIn, () => Stream.never),
        {},
      )

      yield* play.type(HtmlLocator.role('textbox', { name: 'Location' }), `~/${'a'.repeat(1020)}`)

      yield* play.type(name, 'ledger')

      yield* TestClock.adjust('1 second')

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText(
          'The location and name are longer than 1,024 characters. Choose a shorter location.',
        )

      yield* play.expect(button('Create project')).toBeDisabled()
    }),
  )
})
