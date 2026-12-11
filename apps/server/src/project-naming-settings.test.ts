import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { retiredModel } from '@harness/agent-loop/model-provider'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer } from 'effect'

import { withOtherProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { localProjectFolders } from './project-folders.ts'
import { getProjectNamingSettings, ProjectNamingStore } from './project-naming-settings.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'

test('reopens naming choices by project and replaces only the chosen project settings', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject

      const reopen = () => ProjectNamingStore.sqlite(database)

      yield* ProjectNamingStore.use((store) =>
        store.set(cwd, { automaticTitles: false, branchNaming: 'semantic' }, []),
      ).pipe(Effect.provide(reopen()))

      const saved = yield* getProjectNamingSettings(cwd).pipe(Effect.provide(reopen()))
      const other = yield* getProjectNamingSettings(`${cwd}-two`).pipe(Effect.provide(reopen()))

      yield* ProjectNamingStore.use((store) =>
        store.set(cwd, { automaticTitles: true, branchNaming: 'semantic', namingModel: 'stub' }, [
          { id: 'stub' },
        ]),
      ).pipe(Effect.provide(reopen()))

      const updated = yield* getProjectNamingSettings(cwd).pipe(Effect.provide(reopen()))

      return { saved, other, updated }
    }),
  )

  expect(result).toEqual({
    saved: { automaticTitles: false, branchNaming: 'semantic' },
    other: { automaticTitles: true, branchNaming: 'message' },
    updated: { automaticTitles: true, branchNaming: 'semantic', namingModel: 'stub' },
  })
})

test('limits naming RPCs to listed projects and keeps the preview read-only', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const naming = Layer.succeedContext(yield* Layer.build(ProjectNamingStore.sqlite(database)))

      const options = {
        port: 0,
        workspace: previewWorkspace,
        folders: previewProjectFolders,
        naming,
      }

      const target = { project: 'atlas-api' }
      const settings = { ...target, automaticTitles: false, branchNaming: 'semantic' } as const

      const live = yield* serveWorkspace({
        ...options,
        token: access,
        execution: ThreadExecution.readOnly,
      })

      const client = yield* workspaceClient(live.url)

      yield* client.SetProjectNamingSettings(settings)

      const saved = yield* client.GetProjectNamingSettings(target)

      const unknown = yield* Effect.flip(
        client.SetProjectNamingSettings({ ...settings, project: 'missing' }),
      )

      const preview = yield* serveWorkspace(options)
      const reader = yield* workspaceClient(preview.url)
      const defaults = yield* reader.GetProjectNamingSettings(target)
      const rejected = yield* Effect.flip(reader.SetProjectNamingSettings(settings))

      return { saved, unknown, defaults, rejected }
    }),
  )

  expect(result.saved).toEqual({ automaticTitles: false, branchNaming: 'semantic' })
  expect(result.unknown).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
  expect(result.defaults).toEqual({ automaticTitles: true, branchNaming: 'message' })
  expect(result.rejected).toMatchObject({ _tag: 'WorkspaceError', reason: 'ReadOnly' })
})

test('allows a retired naming model to be kept or reset but not newly selected', async () => {
  await run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const naming = Layer.succeedContext(yield* Layer.build(ProjectNamingStore.sqlite(database)))

      const previous = {
        automaticTitles: true,
        branchNaming: 'message',
        namingModel: 'stub',
      } as const

      yield* ProjectNamingStore.use((store) => store.set(cwd, previous, withOtherProvider)).pipe(
        Effect.provide(naming),
      )

      const catalog = withOtherProvider.map((model) =>
        model.id === 'stub' ? retiredModel(model) : model,
      )

      const folders = yield* Layer.build(
        localProjectFolders(catalog).pipe(
          Layer.provide([threadCatalogLayer(database), BunServices.layer]),
        ),
      )

      const server = yield* serveWorkspace({
        port: 0,
        workspace: previewWorkspace,
        folders: Layer.succeedContext(folders),
        naming,
        token: access,
        execution: ThreadExecution.readOnly,
      })

      const client = yield* workspaceClient(server.url)
      const target = { project: cwd }

      const edited = {
        automaticTitles: false,
        branchNaming: 'semantic',
        namingModel: 'stub',
      } as const

      yield* client.SetProjectNamingSettings({ ...target, ...edited })

      const unknown = yield* Effect.flip(
        client.SetProjectNamingSettings({
          ...target,
          ...previous,
          namingModel: 'missing-model',
        }),
      )

      expect(unknown).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })
      expect(yield* client.GetProjectNamingSettings(target)).toEqual(edited)

      yield* client.SetProjectNamingSettings({ ...target, ...edited, namingModel: null })

      const retired = yield* Effect.flip(
        client.SetProjectNamingSettings({ ...target, ...previous }),
      )

      expect(retired).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })

      expect(yield* client.GetProjectNamingSettings(target)).toEqual({
        ...edited,
        namingModel: null,
      })

      yield* client.SetProjectNamingSettings({ ...target, ...edited, namingModel: 'stub-claude' })

      expect(yield* client.GetProjectNamingSettings(target)).toEqual({
        ...edited,
        namingModel: 'stub-claude',
      })
    }),
  )
})
