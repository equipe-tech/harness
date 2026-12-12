import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectFolder } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { BrowseFolders } from '../../queries/BrowseFolders.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { AddProject } from '../project-commands.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { OpenFolderDialogNoDeps } from './OpenFolderDialog.ts'
import { run } from './project-dialog-play.test-utils.ts'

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

test('ignores stale folder actions until the server returns matches for the typed path', async () => {
  const added: Array<string> = []
  const match = { name: 'zinc', path: '/work/zinc', git: false, branch: null, added: false }

  await run(
    Effect.gen(function* () {
      const fresh = yield* Deferred.make<ReadonlyArray<ProjectFolder>>()

      const dialog = OpenFolderDialogNoDeps.pipe(
        Component.provide(
          Layer.mergeAll(
            GetProjectDefaults.toLayer(
              Effect.succeed(() => Effect.succeed({ host: 'studio', folder: '~/Workspaces' })),
            ),
            BrowseFolders.toLayer(
              Effect.succeed(({ path }) =>
                path === '/work/zinc' ? Deferred.await(fresh) : Effect.succeed(folders),
              ),
            ),
            AddProject.toLayer(
              Effect.succeed(({ path }) => {
                added.push(path)

                return Effect.succeed({ name: 'zinc', path })
              }),
            ),
          ),
        ),
      )

      const play = yield* HtmlPlay.make(dialog, {})

      yield* play.expect(HtmlLocator.role('option')).toHaveCount(2)

      yield* play.type(field, '~/Workspaces/')

      yield* TestClock.adjust('1 second')

      yield* play.click(Locator.text('ledger'))

      yield* play.type(field, '/work/zinc')

      yield* TestClock.adjust('1 second')

      yield* play.keydown(field, 'Enter')

      expect(added).toEqual([])

      yield* play.expect(addButton).toBeDisabled()

      yield* play.expect(HtmlLocator.role('option')).toHaveCount(0)

      yield* play.keydown(field, 'ArrowDown')

      yield* play.keydown(field, 'Tab')

      yield* play.expectIgnored()

      play.root.send({ _tag: 'SelectedFolder', path: '/home/ana/Workspaces/ledger' })

      play.root.send({ _tag: 'EnteredFolder', path: '/home/ana/Workspaces/harness' })

      play.root.send({ _tag: 'RequestedAdd' })

      yield* play.expect(field).toHaveValue('/work/zinc')

      expect(play.root.model()?.selected).toBeNull()
      expect(added).toEqual([])

      yield* Deferred.succeed(fresh, [match])

      yield* play.expect(Locator.text('zinc')).toHaveCount(1)

      yield* play.click(addButton)
    }),
  )

  expect(added).toEqual(['/work/zinc'])
})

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

  const emitted = await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(dialog, {})

      yield* play.expect(field).toHaveValue('~/Workspaces/')

      yield* play.expect(addButton).toBeDisabled()

      yield* play.type(field, '~/Workspaces/zz')

      yield* TestClock.adjust('1 second')

      yield* play.expect(Locator.text('No folders match this path.')).toHaveCount(1)

      yield* play.expect(addButton).toBeDisabled()

      yield* play.type(field, '~/Workspaces/le')

      yield* TestClock.adjust('1 second')

      yield* play.keydown(field, 'Enter')

      return play.root.emitted
    }),
  )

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

  await run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(dialog, {})

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Could not read the default folder. Type a folder path on the server.')

      yield* play.type(field, '/home/ana/Workspaces/')

      yield* TestClock.adjust('1 second')

      yield* play.expect(HtmlLocator.role('alert')).toHaveCount(0)

      yield* play.expect(HtmlLocator.role('option')).toHaveCount(2)
    }),
  )
})
