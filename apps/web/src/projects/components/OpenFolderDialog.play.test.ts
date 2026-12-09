import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectFolder } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { BrowseFolders } from '../../queries/BrowseFolders.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { AddProject } from '../project-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { OpenFolderDialogNoDeps } from './OpenFolderDialog.ts'

const folders: ReadonlyArray<ProjectFolder> = [
  {
    name: 'harness',
    path: '/home/ana/Workspaces/harness',
    git: true,
    branch: 'next',
    added: false,
  },
  { name: 'ledger', path: '/home/ana/Workspaces/ledger', git: false, branch: null, added: false },
]

const field = HtmlLocator.role('textbox', { name: 'Folder path' })
const addButton = HtmlLocator.role('button', { name: 'Add project' })

test('adds the folder that the typed name starts and refuses a path without folders', async () => {
  const added: Array<string> = []

  const dialog = OpenFolderDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetProjectDefaults.toLayer(
          Effect.succeed(() => Effect.succeed({ host: 'studio', folder: '~/Workspaces' })),
        ),
        BrowseFolders.toLayer(
          Effect.succeed(({ path }) => {
            const typed = path.slice(path.lastIndexOf('/') + 1)

            return Effect.succeed(folders.filter(({ name }) => name.startsWith(typed)))
          }),
        ),
        AddProject.toLayer(
          Effect.succeed(({ path }) =>
            Effect.sync(() => {
              added.push(path)

              return { name: 'ledger', path }
            }),
          ),
        ),
      ),
    ),
  )

  const emitted = await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(dialog, {})

    yield* play.expect(field).toHaveValue('~/Workspaces/')

    yield* play.expect(addButton).toBeDisabled()

    yield* play.type(field, '~/Workspaces/zz')

    yield* play.expect(Locator.text('No folders match this path.')).toHaveCount(1)

    yield* play.expect(addButton).toBeDisabled()

    yield* play.type(field, '~/Workspaces/le')

    yield* play.keydown(field, 'Enter')

    return play.root.emitted
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

  expect(added).toEqual(['/home/ana/Workspaces/ledger'])

  expect(emitted).toEqual([
    ProjectDialogEvents.Added({ project: { name: 'ledger', path: '/home/ana/Workspaces/ledger' } }),
  ])
})

test('asks for a typed path when the default folder is unreadable and browses the typed path', async () => {
  const dialog = OpenFolderDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetProjectDefaults.toLayer(
          Effect.succeed(() => Effect.fail(WorkspaceError.make({ reason: 'Unavailable' }))),
        ),
        BrowseFolders.toLayer(Effect.succeed(() => Effect.succeed(folders))),
        AddProject.toLayer(Effect.succeed(() => Effect.never)),
      ),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(dialog, {})

    yield* play
      .expect(HtmlLocator.role('alert'))
      .toHaveText('Could not read the default folder. Type a folder path on the server.')

    yield* play.type(field, '/home/ana/Workspaces/')

    yield* play.expect(HtmlLocator.role('alert')).toHaveCount(0)

    yield* play.expect(HtmlLocator.role('option')).toHaveCount(2)
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})
