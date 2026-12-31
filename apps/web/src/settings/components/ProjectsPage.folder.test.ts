import { test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { ProjectsPage } from './ProjectsPage.ts'

const projects = workspaceRequests('GetProjectDefaults', 'SetDefaultFolder', 'ListProjects')

test('shows the canonical default folder after saving instead of restoring the old folder', async () => {
  let folder = '~/Workspaces'
  const defaults = () => Effect.succeed({ host: 'studio', folder })

  const client = workspaceHttp(projects).pipe(
    Layer.provide(
      projects.toLayer({
        ListProjects: () => Effect.succeed([]),
        GetProjectDefaults: defaults,
        SetDefaultFolder: ({ path }) => {
          folder = path.replace('/home/ana/', '~/')

          return defaults()
        },
      }),
    ),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ProjectsPage.pipe(Component.provide(client)), {
      live: true,
      captain: null,
      project: null,
    })

    const input = HtmlLocator.role('textbox')

    yield* play.expect(input).toHaveValue('~/Workspaces')

    yield* play.type(input, '/home/ana/projects')

    yield* play.keydown(input, 'Enter')

    yield* play.expect(input).toHaveValue('~/projects')
  }).pipe(
    Effect.scoped,
    Effect.provide([KeyValueStore.layerMemory, TestHost.layer()]),
    Effect.runPromise,
  )
})
