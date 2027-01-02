import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderError, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { SideChatChange, StartSideChat } from '@harness/contracts/side-chat'
import type { ThreadSummary, TimelineEntry } from '@harness/contracts/workspace-rpc'
import {
  makeThreadAuthority,
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Redacted, Stream } from 'effect'

import { assistantText, stubModel } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { git } from './git-checkout.ts'
import { localProjectFolders } from './project-folders.ts'
import { makeRenameBranch } from './rename-branch.ts'
import { lastText, pollUntil } from './scenario.test-utils.ts'
import { TraceRetention } from './server-trace.ts'
import { serveWorkspace } from './server.ts'
import { sideChatsLayer } from './side-chats.ts'
import { threadArchiveLayer } from './thread-archive.ts'
import { threadCreationLayer } from './thread-creation.ts'
import { threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { threadForksLayer } from './thread-forks.ts'
import { residentThread } from './thread-lookup.ts'
import { makeThreadRequests } from './thread-requests.ts'
import { noMeterSources } from './workspace-meters.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace } from './workspace.ts'
import { commit, templateRepository } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const models = [{ ...stubModel, contextWindow: 200_000 }]

const repository = templateRepository('harness-side-chat-template-', (directory) =>
  git(directory, [...commit, '--allow-empty', '-m', 'Seed']),
)

type Replies = Readonly<
  Record<string, (request: ModelRequest) => Stream.Stream<ProviderEvent, ProviderError>>
>

export const sideProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-side-chats-' }),
  )

  const project = join(directory, 'project')
  const template = yield* Effect.promise(repository)

  yield* fs.copy(template, project)

  const database = join(directory, 'threads.sqlite')
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
  const threads = yield* Effect.provide(ThreadCatalog, catalog)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  yield* threads.addProject(project)

  return { fs, directory, project, database, catalog, threads, store }
})

export const sideServer = Effect.fnUntraced(function* (
  { directory, project, database, catalog, threads, store }: Effect.Success<typeof sideProject>,
  replies: Replies,
  beforeRun: (id: ThreadId) => Effect.Effect<void> = () => Effect.void,
) {
  const requests: Array<ModelRequest> = []

  const providers = () =>
    Layer.succeed(ModelProvider, {
      models,
      stream: (request) => {
        requests.push(request)

        return replies[lastText(request)]?.(request) ?? Stream.never
      },
    })

  const authority = yield* makeThreadAuthority
  const forgotten: Array<ReadonlyArray<string>> = []

  const shared = Layer.mergeAll(
    catalog,
    worktreeReclaimLayer(() => join(directory, 'worktrees')).pipe(Layer.provide(catalog)),
    Layer.succeed(TraceRetention, {
      forgetThreads: (ids) => Effect.sync(() => forgotten.push(ids)),
    }),
  ).pipe(Layer.provideMerge(BunServices.layer))

  const built = yield* Layer.build(shared)
  const base = Layer.succeedContext(built)
  const worktrees = Context.get(built, WorktreeReclaim)
  const { service } = yield* makeThreadRequests(database, authority, residentThread(threads))

  const tools = yield* runtimeToolDefinitions(
    database,
    models,
    makeRenameBranch(threads, worktrees),
  )

  const recovery: typeof worktrees.recovery = {
    ...worktrees.recovery,
    ensure: (thread) => Effect.andThen(beforeRun(thread.id), worktrees.recovery.ensure(thread)),
  }

  const execution = Layer.succeedContext(
    yield* Layer.build(
      threadExecutionLayer(
        database,
        authority,
        providers,
        catalog,
        directory,
        undefined,
        tools.loop,
        undefined,
        recovery,
        service,
      ).pipe(Layer.provide(base)),
    ),
  )

  const services = Layer.mergeAll(base, execution)

  const creation = Layer.succeedContext(
    yield* Layer.build(
      threadCreationLayer(providers, () => join(directory, 'worktrees'), directory).pipe(
        Layer.provide(services),
      ),
    ),
  )

  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database, authority, catalog, { ...noMeterSources, models, tools }),
    folders: localProjectFolders(models).pipe(Layer.provide(services)),
    execution,
    creation,
    archive: threadArchiveLayer(authority).pipe(Layer.provide(services)),
    deletion: threadDeletionLayer(authority).pipe(Layer.provide(services)),
    sideChats: sideChatsLayer(database, authority, providers).pipe(Layer.provide(services)),
    forks: threadForksLayer(database).pipe(Layer.provide(services)),
  })

  const rpc = yield* workspaceClient(url)

  const list = (headers: Readonly<Record<string, string>> = { 'x-harness-side-chats': '1' }) =>
    workspaceStream(url, (client) =>
      client.WatchWorkspace(undefined, {
        headers: { authorization: `Bearer ${Redacted.value(access)}`, ...headers },
      }),
    )

  const listed = (done: (thread: ThreadSummary) => boolean) =>
    list().pipe(
      Stream.flatMap(({ threads }) => Stream.fromIterable(threads.filter(done))),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    )

  const { agentBusy } = Context.get(yield* Layer.build(execution), ThreadExecution)

  const settled = (id: ThreadId) =>
    pollUntil(store.read(id), (events) => events.at(-1)?._tag === 'RunEnded' && !agentBusy(id))

  const held = (id: ThreadId) =>
    pollUntil(
      store.read(id),
      (events) => events.at(-1)?._tag === 'RunPaused' && !authority.running.has(id),
    )

  const send = (id: ThreadId, text: string) =>
    rpc.SubmitThreadInput({ id, inputId: InputId.make(crypto.randomUUID()), text })

  const change = (id: ThreadId, next: SideChatChange) => rpc.ChangeSideChat({ id, change: next })

  const rows = (id: ThreadId) => {
    using reader = new Database(database, { readonly: true })

    return reader
      .query('SELECT sequence, payload, recorded_at FROM thread_events WHERE thread_id = ?')
      .all(id)
  }

  const create = (text: string, isolated = false) =>
    rpc.CreateThread({
      inputId: InputId.make(crypto.randomUUID()),
      text,
      project,
      checkout: isolated ? { _tag: 'NewWorktree', base: 'main' } : { _tag: 'Current' },
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    })

  return {
    rpc,
    authority,
    execution: Context.get(yield* Layer.build(execution), ThreadExecution),
    requests,
    forgotten,
    list,
    listed,
    settled,
    held,
    send,
    change,
    rows,
    create,
  }
})

export const working = () =>
  Stream.concat(Stream.make(assistantText('Reading the parser.')), Stream.never)

export const reasonOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => ('reason' in error ? error.reason : error._tag))

export const ask = (
  parent: ThreadId,
  id: string,
  text: string,
  options: Partial<StartSideChat> = {},
): StartSideChat => ({
  parent,
  id: ThreadId.make(id),
  inputId: InputId.make(`input-${id}`),
  text,
  access: 'ReadOnly',
  model: 'stub',
  thinking: 'low',
  speed: 'standard',
  ...options,
})

export const spoken = (timeline: ReadonlyArray<TimelineEntry>) =>
  timeline.flatMap((entry) => (entry._tag === 'Message' ? [entry.text] : []))
