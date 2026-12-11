import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { retiredModel } from '@harness/agent-loop/model-provider'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Scheduler } from 'effect'

import { withOtherProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { localProjectFolders } from './project-folders.ts'
import { getProjectNamingSettings, ProjectNamingStore } from './project-naming-settings.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'

test('keeps concurrent field edits when reopening a project without changing other projects', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject

      const reopen = () => ProjectNamingStore.sqlite(database)

      yield* ProjectNamingStore.use((store) =>
        Effect.all(
          [
            store.update(cwd, { field: 'automaticTitles', value: false }, []),
            store.update(cwd, { field: 'branchNaming', value: 'semantic' }, []),
          ],
          { concurrency: 'unbounded' },
        ),
      ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 8), Effect.provide(reopen()))

      const saved = yield* getProjectNamingSettings(cwd).pipe(Effect.provide(reopen()))
      const other = yield* getProjectNamingSettings(`${cwd}-two`).pipe(Effect.provide(reopen()))

      yield* ProjectNamingStore.use((store) =>
        store.update(cwd, { field: 'namingModel', value: 'stub' }, [{ id: 'stub' }]),
      ).pipe(Effect.provide(reopen()))

      const updated = yield* getProjectNamingSettings(cwd).pipe(Effect.provide(reopen()))

      return { saved, other, updated }
    }),
  )

  expect(result).toEqual({
    saved: { automaticTitles: false, branchNaming: 'semantic' },
    other: { automaticTitles: true, branchNaming: 'message' },
    updated: { automaticTitles: false, branchNaming: 'semantic', namingModel: 'stub' },
  })
})

const namingWorkspace = Effect.gen(function* () {
  const { database } = yield* threadProject
  const naming = Layer.succeedContext(yield* Layer.build(ProjectNamingStore.sqlite(database)))
  const options = { port: 0, workspace: previewWorkspace, folders: previewProjectFolders, naming }

  const live = yield* serveWorkspace({
    ...options,
    token: access,
    execution: ThreadExecution.readOnly,
  })

  return { client: yield* workspaceClient(live.url), options }
})

test('a stale branch edit cannot restore a revoked naming model, including from a legacy client', async () => {
  await run(
    Effect.gen(function* () {
      const { client } = yield* namingWorkspace
      const target = { project: 'atlas-api' }

      const model = (value: string | null) =>
        client.UpdateProjectNamingSetting({ ...target, change: { field: 'namingModel', value } })

      yield* model('claude-opus-5-5')

      const stale = yield* client.GetProjectNamingSettings(target)

      expect(stale.namingModel).toBe('claude-opus-5-5')

      yield* model(null)

      const rejected = yield* Effect.flip(
        client.SetProjectNamingSettings({ ...target, ...stale, branchNaming: 'semantic' }),
      )

      expect(rejected).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })

      const saved = yield* client.UpdateProjectNamingSetting({
        ...target,
        change: { field: 'branchNaming', value: 'semantic' },
      })

      const expected = {
        automaticTitles: true,
        branchNaming: 'semantic',
        namingModel: null,
      } as const

      expect(saved).toEqual(expected)
      expect(yield* client.GetProjectNamingSettings(target)).toEqual(expected)
    }),
  )
})

test('limits naming RPCs to listed projects and keeps the preview read-only', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { client, options } = yield* namingWorkspace
      const target = { project: 'atlas-api' }
      const edit = { ...target, change: { field: 'automaticTitles', value: false } } as const

      yield* client.UpdateProjectNamingSetting(edit)

      const saved = yield* client.GetProjectNamingSettings(target)

      const unknown = yield* Effect.flip(
        client.UpdateProjectNamingSetting({ ...edit, project: 'missing' }),
      )

      const preview = yield* serveWorkspace(options)
      const reader = yield* workspaceClient(preview.url)
      const defaults = yield* reader.GetProjectNamingSettings(target)
      const rejected = yield* Effect.flip(reader.UpdateProjectNamingSetting(edit))

      return { saved, unknown, defaults, rejected }
    }),
  )

  expect(result.saved).toEqual({ automaticTitles: false, branchNaming: 'message' })
  expect(result.unknown).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
  expect(result.defaults).toEqual({ automaticTitles: true, branchNaming: 'message' })
  expect(result.rejected).toMatchObject({ _tag: 'WorkspaceError', reason: 'ReadOnly' })
})

test('allows a retired naming model to be kept or reset but not newly selected', async () => {
  await run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const naming = Layer.succeedContext(yield* Layer.build(ProjectNamingStore.sqlite(database)))

      yield* ProjectNamingStore.use((store) =>
        store.update(cwd, { field: 'namingModel', value: 'stub' }, withOtherProvider),
      ).pipe(Effect.provide(naming))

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

      const model = (value: string | null) =>
        client.UpdateProjectNamingSetting({ ...target, change: { field: 'namingModel', value } })

      yield* client.UpdateProjectNamingSetting({
        ...target,
        change: { field: 'branchNaming', value: 'semantic' },
      })

      const edited = {
        automaticTitles: true,
        branchNaming: 'semantic',
        namingModel: 'stub',
      } as const

      const unknown = yield* Effect.flip(model('missing-model'))

      expect(unknown).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })
      expect(yield* client.GetProjectNamingSettings(target)).toEqual(edited)

      yield* model(null)

      const retired = yield* Effect.flip(model('stub'))

      expect(retired).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })

      expect(yield* client.GetProjectNamingSettings(target)).toEqual({
        ...edited,
        namingModel: null,
      })

      yield* model('stub-claude')

      expect(yield* client.GetProjectNamingSettings(target)).toEqual({
        ...edited,
        namingModel: 'stub-claude',
      })
    }),
  )
})
