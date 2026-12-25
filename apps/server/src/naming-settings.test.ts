import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { retiredModel } from '@harness/agent-loop/model-provider'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Scheduler } from 'effect'

import { withOtherProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { NamingStore } from './naming-settings.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { localProjectFolders } from './project-folders.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'

test('keeps concurrent field edits when reopening the workspace', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database } = yield* threadProject

      const reopen = () => NamingStore.sqlite(database)

      yield* NamingStore.use((store) =>
        Effect.all(
          [
            store.update({ field: 'automaticTitles', value: false }, []),
            store.update({ field: 'namingModel', value: 'stub' }, [{ id: 'stub' }]),
          ],
          { concurrency: 'unbounded' },
        ),
      ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 8), Effect.provide(reopen()))

      return yield* NamingStore.use((store) => store.get).pipe(Effect.provide(reopen()))
    }),
  )

  expect(result).toEqual({ automaticTitles: false, namingModel: 'stub' })
})

const namingWorkspace = Effect.gen(function* () {
  const { database } = yield* threadProject
  const naming = Layer.succeedContext(yield* Layer.build(NamingStore.sqlite(database)))
  const options = { port: 0, workspace: previewWorkspace, folders: previewProjectFolders, naming }

  const live = yield* serveWorkspace({
    ...options,
    token: access,
    execution: ThreadExecution.readOnly,
  })

  return { client: yield* workspaceClient(live.url), options }
})

test('a stale title edit cannot restore a revoked naming model', async () => {
  await run(
    Effect.gen(function* () {
      const { client } = yield* namingWorkspace

      const model = (value: string | null) =>
        client.UpdateNamingSetting({ change: { field: 'namingModel', value } })

      yield* model('claude-opus-5-6')

      const stale = yield* client.GetNamingSettings()

      expect(stale.namingModel).toBe('claude-opus-5-6')

      yield* model(null)

      const saved = yield* client.UpdateNamingSetting({
        change: { field: 'automaticTitles', value: false },
      })

      const expected = { automaticTitles: false, namingModel: null }

      expect(saved).toEqual(expected)
      expect(yield* client.GetNamingSettings()).toEqual(expected)
    }),
  )
})

test('keeps the preview naming settings read-only', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { client, options } = yield* namingWorkspace
      const edit = { change: { field: 'automaticTitles', value: false } } as const

      yield* client.UpdateNamingSetting(edit)

      const saved = yield* client.GetNamingSettings()

      const preview = yield* serveWorkspace(options)
      const reader = yield* workspaceClient(preview.url)
      const defaults = yield* reader.GetNamingSettings()
      const rejected = yield* Effect.flip(reader.UpdateNamingSetting(edit))

      return { saved, defaults, rejected }
    }),
  )

  expect(result.saved).toEqual({ automaticTitles: false })
  expect(result.defaults).toEqual({ automaticTitles: true })
  expect(result.rejected).toMatchObject({ _tag: 'WorkspaceError', reason: 'ReadOnly' })
})

test('allows a retired naming model to be kept or reset but not newly selected', async () => {
  await run(
    Effect.gen(function* () {
      const { database } = yield* threadProject
      const naming = Layer.succeedContext(yield* Layer.build(NamingStore.sqlite(database)))

      yield* NamingStore.use((store) =>
        store.update({ field: 'namingModel', value: 'stub' }, withOtherProvider),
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

      const model = (value: string | null) =>
        client.UpdateNamingSetting({ change: { field: 'namingModel', value } })

      yield* client.UpdateNamingSetting({
        change: { field: 'automaticTitles', value: false },
      })

      const edited = { automaticTitles: false, namingModel: 'stub' }

      const unknown = yield* Effect.flip(model('missing-model'))

      expect(unknown).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })
      expect(yield* client.GetNamingSettings()).toEqual(edited)

      yield* model(null)

      const retired = yield* Effect.flip(model('stub'))

      expect(retired).toMatchObject({ _tag: 'WorkspaceError', reason: 'InvalidSettings' })

      expect(yield* client.GetNamingSettings()).toEqual({
        ...edited,
        namingModel: null,
      })

      yield* model('stub-claude')

      expect(yield* client.GetNamingSettings()).toEqual({
        ...edited,
        namingModel: 'stub-claude',
      })
    }),
  )
})
