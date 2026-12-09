import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import type { CreateProject, ProjectCreation } from '@harness/contracts/project-creation'
import { Effect, Layer, Stream } from 'effect'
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
  status: GitHubStatus,
  create: (request: CreateProject) => Stream.Stream<ProjectCreation>,
  added: Array<string> = [],
) =>
  NewProjectDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetGitHubStatus.toLayer(Effect.succeed(() => Effect.succeed(status))),
        GetProjectDefaults.toLayer(
          Effect.succeed(() => Effect.succeed({ host: 'studio', folder: '~/Workspaces' })),
        ),
        ListGitHubOrganizations.toLayer(Effect.succeed(() => Effect.succeed(['equipe-tech']))),
        InspectProjectTarget.toLayer(
          Effect.succeed(({ path }) =>
            Effect.succeed({ shown: path, exists: path.endsWith('/taken') }),
          ),
        ),
        ConnectGitHub.toLayer(Effect.succeed(() => Stream.never)),
        StartProjectCreation.toLayer(Effect.succeed(create)),
        AddProject.toLayer(
          Effect.succeed(({ path }) => {
            added.push(path)

            return Effect.succeed(ledger)
          }),
        ),
        RefreshGitHub.layer,
      ),
    ),
  )

const signedIn = GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })

test('creates the folder and its private GitHub repository, then reports the project', async () => {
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
          ).pipe(Stream.concat(Stream.never))
        }),
        {},
      )

      yield* play.type(name, 'ledger')

      yield* play.click(button('Create project'))

      return play.root.emitted
    }),
  )

  expect(requests).toEqual([
    {
      name: 'ledger',
      location: '~/Workspaces/',
      github: { owner: 'ana', visibility: 'Private' },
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

      yield* play.click(button('Create project'))

      yield* play.expect(Locator.text('Create on GitHub')).toHaveCount(0)

      yield* play.expect(Locator.text('Add project')).toHaveCount(1)
    }),
  )

  expect(requests).toEqual([{ name: 'ledger', location: '~/Workspaces/', github: null }])
})
