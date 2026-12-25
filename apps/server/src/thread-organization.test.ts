import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Schema } from 'effect'

import { localProjectFolders, ProjectFolders } from './project-folders.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadOrganization, threadOrganizationLayer } from './thread-organization.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const finishedRun = Schema.decodeUnknownSync(Schema.Array(ThreadEventData))([
  { _tag: 'InputQueued', inputId: 'input', text: 'Fix the sidebar', delivery: 'Interrupt' },
  { _tag: 'InputAccepted', inputId: 'input', runId: 'run' },
  { _tag: 'RunEnded', runId: 'run' },
])

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const project = join(directory, 'harness')
  const filename = join(directory, 'threads.sqlite')

  yield* fs.makeDirectory(project)

  const built = yield* Layer.build(threadCatalogLayer(filename))
  const catalog = Layer.succeedContext(built)
  const threads = Context.get(built, ThreadCatalog)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

  const reader = yield* WorkspaceReader.pipe(
    Effect.provide(localWorkspace(filename, yield* makeThreadAuthority, catalog)),
  )

  const create = (saved: { readonly project?: string }) =>
    threads.create({
      cwd: project,
      ...saved,
      systemPrompt: '',
      model: 'm',
      thinking: 'low',
      speed: 'standard',
    })

  const folders = localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer]))

  return { project, filename, catalog, threads, store, reader, create, folders }
})

test('uses the first accepted input as the fallback title in the workspace list and thread detail', async () => {
  const titles = await run(
    Effect.gen(function* () {
      const { id, database } = yield* threadProject

      const history = Schema.decodeUnknownSync(Schema.Array(ThreadEventData))([
        { _tag: 'InputQueued', inputId: 'a', text: 'Review the layout', delivery: 'FollowUp' },
        { _tag: 'InputQueued', inputId: 'b', text: 'Fix the crash', delivery: 'Interrupt' },
        { _tag: 'InputAccepted', inputId: 'b', runId: 'run-b' },
        { _tag: 'RunEnded', runId: 'run-b' },
        { _tag: 'InputAccepted', inputId: 'a', runId: 'run-a' },
        { _tag: 'RunEnded', runId: 'run-a' },
      ])

      yield* ThreadStore.use((store) => store.appendBatch(id, history)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
      )

      const { threads } = yield* reader.readWorkspace()
      const detail = yield* reader.GetThread({ id })

      return { list: threads[0]?.title, detail: detail.title }
    }),
  )

  expect(titles).toEqual({ list: 'Fix the crash', detail: 'Fix the crash' })
})

test('renames, pins, and marks a read thread unread in the workspace list', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { project, filename, catalog, threads, store, reader, create } = yield* setup
      const id = yield* create({ project })

      yield* store.appendBatch(id, finishedRun)

      yield* threads.markRead(id, 3)

      const summary = () =>
        reader
          .readWorkspace()
          .pipe(Effect.map(({ threads: listed }) => listed.find((thread) => thread.id === id)))

      const before = yield* summary()

      const organized = yield* ThreadOrganization.use((service) =>
        Effect.gen(function* () {
          yield* service.rename(id, 'Sidebar polish')

          yield* service.pin(id, true)

          yield* service.markUnread(id)

          const missing = yield* service
            .rename(ThreadId.make('missing'), 'Nothing')
            .pipe(Effect.flip)

          return { location: yield* service.location(id), missing: missing.reason }
        }),
      ).pipe(
        Effect.provide(
          threadOrganizationLayer(filename).pipe(
            Layer.provide(worktreeReclaimLayer()),
            Layer.provide([catalog, BunServices.layer]),
          ),
        ),
      )

      return { before, after: yield* summary(), ...organized }
    }),
  )

  expect(result.before).toMatchObject({ title: 'Fix the sidebar', status: 'Idle' })
  expect(result.before?.pinnedAt).toBeUndefined()
  expect(result.after).toMatchObject({ title: 'Sidebar polish', status: 'Done' })
  expect(result.after?.pinnedAt).toBeNumber()
  expect(result.location.path).toEndWith('/harness')
  expect(result.missing).toBe('NotFound')
})

test('renames a project, refuses removal during a run, and restores it when added again', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { project, store, reader, create, folders } = yield* setup
      const id = yield* create({ project })
      const append = (events: typeof finishedRun) => store.appendBatch(id, events)

      yield* append(finishedRun.slice(0, 2))

      const sidebar = () =>
        reader
          .readWorkspace()
          .pipe(Effect.map(({ threads: listed }) => listed.map(({ projectName }) => projectName)))

      return yield* ProjectFolders.use((service) =>
        Effect.gen(function* () {
          yield* service.rename(project, 'Harness app')

          const missing = yield* service.rename(`${project}-gone`, 'Gone').pipe(Effect.flip)
          const { projects } = yield* service.newChat
          const renamed = { projects, listed: yield* service.list, sidebar: yield* sidebar() }
          const running = yield* service.remove(project).pipe(Effect.flip)

          yield* append(finishedRun.slice(2))

          yield* service.remove(project)

          const removed = {
            projects: (yield* service.newChat).projects,
            listed: yield* service.list,
            sidebar: yield* sidebar(),
          }

          const added = yield* service.add(project)

          return {
            missing: missing.reason,
            renamed,
            running: running.reason,
            removed,
            added,
            restored: yield* sidebar(),
          }
        }),
      ).pipe(Effect.provide(folders))
    }),
  )

  expect(result.missing).toBe('NotFound')
  expect(result.renamed.projects.map(({ name }) => name)).toEqual(['Harness app'])
  expect(result.renamed.listed.map(({ name }) => name)).toEqual(['Harness app'])
  expect(result.renamed.sidebar).toEqual(['Harness app'])
  expect(result.running).toBe('OpenRun')
  expect(result.removed).toEqual({ projects: [], listed: [], sidebar: [] })
  expect(result.added.name).toBe('Harness app')
  expect(result.restored).toEqual(['Harness app'])
})

test('removes a project known only from a thread folder and restores it from one of its threads', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { project, store, reader, create, folders } = yield* setup
      const id = yield* create({})

      yield* store.appendBatch(id, finishedRun)

      const listed = () =>
        reader.readWorkspace().pipe(Effect.map(({ threads: shown }) => shown.map(({ id }) => id)))

      return yield* ProjectFolders.use((service) =>
        Effect.gen(function* () {
          const before = yield* service.list

          yield* service.remove(project)

          const removed = { listed: yield* service.list, sidebar: yield* listed() }
          const history = yield* reader.readThread(id)

          yield* service.restoreThreadProject(id)

          return {
            project,
            before: before.map(({ path }) => path),
            removed,
            title: history.detail.title,
            restored: {
              listed: (yield* service.list).map(({ path }) => path),
              sidebar: yield* listed(),
            },
          }
        }),
      ).pipe(Effect.provide(folders))
    }),
  )

  expect(result.before).toEqual([result.project])
  expect(result.removed).toEqual({ listed: [], sidebar: [] })
  expect(result.title).toBe('Fix the sidebar')
  expect(result.restored.listed).toEqual([result.project])
  expect(result.restored.sidebar).toHaveLength(1)
})
