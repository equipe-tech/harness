import { basename, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { attachmentSizeLimit } from '@harness/contracts/input-attachment'
import {
  WorkspaceRpc,
  WorkspaceUploadRpc,
  workspaceRpcPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, FileSystem, Layer, Redacted, Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { imageUpload } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { mentionSourcesLayer } from './mention-sources.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { localProjectFolders } from './project-folders.ts'
import { serveWorkspace } from './server.ts'
import { threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { threadOrganizationLayer } from './thread-organization.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace } from './workspace.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const models = [
  {
    id: 'fixture-vision',
    name: 'Vision',
    provider: 'Codex',
    imageInput: true,
    imageRequestByteLimit: 2 * attachmentSizeLimit,
    documentPageLimit: 100,
    thinkingLevels: ['off'],
    speeds: ['standard'],
    contextWindow: 200_000,
  },
  {
    id: 'fixture-text',
    name: 'Text',
    provider: 'Codex',
    imageInput: false,
    thinkingLevels: ['off'],
    speeds: ['standard'],
    contextWindow: 200_000,
  },
] as const satisfies ReadonlyArray<ModelCapability>

export const selection = { model: 'fixture-vision', thinking: 'off', speed: 'standard' }
export const upload = { ...imageUpload, bytes: new Uint8Array(imageUpload.bytes) }
export const access = Redacted.make('attachment-rpc-fixture')

export const workspaceClient = Effect.fnUntraced(function* (url: URL) {
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.mapRequest(
        HttpClientRequest.setHeaders({
          Origin: url.origin,
          Authorization: `Bearer ${Redacted.value(access)}`,
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const protocol = (path: string) =>
    RpcClient.layerProtocolHttp({ url: new URL(path, url).href }).pipe(
      Layer.provide([RpcSerialization.layerJson, http]),
    )

  const workspace = yield* RpcClient.make(WorkspaceRpc.omit('UploadAttachment')).pipe(
    Effect.provide(protocol(workspaceRpcPath)),
  )

  const uploads = yield* RpcClient.make(WorkspaceUploadRpc).pipe(
    Effect.provide(protocol(workspaceUploadPath)),
  )

  return { ...workspace, ...uploads }
})

type ServeOptions = Parameters<typeof serveWorkspace>[0]

export const serveForFile = (
  scope: Scope.Scope,
  prefix: string,
  options: Pick<ServeOptions, 'token' | 'sessionKey'>,
  seed: (database: string) => void = () => undefined,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped({ prefix }), 'threads.sqlite')

    seed(database)

    const { url } = yield* serveWorkspace({
      ...options,
      port: 0,
      workspace: localWorkspace(database, yield* makeThreadAuthority),
      folders: previewProjectFolders,
    })

    return url
  }).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  )

export const serveLiveAndPreview = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  stores: Pick<ServeOptions, 'lifecycle' | 'threadGroups'>,
) {
  const options = { port: 0, token: access, folders: previewProjectFolders, ...stores }

  const live = yield* serveWorkspace({
    ...options,
    workspace: localWorkspace(database, authority),
    execution: ThreadExecution.readOnly,
  })

  const preview = yield* serveWorkspace({ ...options, workspace: previewWorkspace })
  const headers = { authorization: `Bearer ${Redacted.value(access)}` }

  const pull = yield* Stream.toPull(
    workspaceStream(live.url, (socket) => socket.WatchWorkspace(undefined, { headers })),
  )

  return {
    client: yield* workspaceClient(live.url),
    passive: yield* workspaceClient(preview.url),
    pull,
    summary: Effect.map(pull, ([frame]) => frame.threads[0]),
  }
})

export const watch = (url: URL, id: ThreadId) =>
  workspaceStream(url, (client) =>
    client.WatchThread({ id }, { headers: { authorization: `Bearer ${Redacted.value(access)}` } }),
  ).pipe(
    Stream.filter((frame) => frame._tag === 'Detail'),
    Stream.map(({ thread }) => thread),
  )

export const setup = Effect.fnUntraced(function* (stream?: ModelProvider['Service']['stream']) {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-attachment-rpc-' }),
  )

  const worktreeHome = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-attachment-worktrees-' }),
  )

  const worktrees = (project: string) => join(worktreeHome, basename(project))

  const home = join(directory, 'home')
  const database = join(directory, 'threads.sqlite')
  const images = `${database}.attachments`
  const catalogContext = yield* Layer.build(threadCatalogLayer(database))
  const catalog = Layer.succeedContext(catalogContext)
  const threads = Context.get(catalogContext, ThreadCatalog)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  const create = (model = selection.model) =>
    threads.create({
      ...selection,
      model,
      cwd: directory,
      systemPrompt: 'Fixture',
    })

  const id = yield* create()
  const other = yield* create('fixture-text')
  const waiting = yield* create()
  const waitingRun = RunId.make('waiting')

  yield* store.append(waiting, {
    _tag: 'QuestionAsked',
    runId: waitingRun,
    toolCallId: ToolCallId.make('ask'),
    questions: [{ question: 'Which color?', field: 'ShortText', options: [] }],
  })

  yield* threads.addProject(directory)

  const sent = yield* Deferred.make<void>()

  const providers = () =>
    Layer.succeed(ModelProvider, {
      models,
      stream:
        stream ??
        (() =>
          Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(assistantText('Seen.'), responseEnded())),
          )),
    })

  const reclaim = worktreeReclaimLayer(worktrees).pipe(Layer.provide([catalog, BunServices.layer]))

  const authority = yield* makeThreadAuthority

  const execution = yield* Layer.build(
    threadExecutionLayer(database, authority, providers, catalog, home).pipe(
      Layer.provide(BunServices.layer),
    ),
  )

  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database, authority),
    folders: localProjectFolders(models).pipe(Layer.provide([catalog, BunServices.layer])),
    execution: Layer.succeedContext(execution),
    creation: threadCreationLayer(providers, worktrees, home).pipe(
      Layer.provide([catalog, reclaim, BunServices.layer]),
    ),
    sources: mentionSourcesLayer(home).pipe(Layer.provide([catalog, reclaim, BunServices.layer])),
    organization: threadOrganizationLayer(database).pipe(
      Layer.provide([catalog, reclaim, BunServices.layer]),
    ),
  })

  const rpc = yield* workspaceClient(url)

  return {
    fs,
    authority,
    database,
    directory,
    home,
    images,
    threads,
    store,
    id,
    other,
    waiting,
    waitingRun,
    sent,
    rpc,
    url,
    worktrees,
  }
})
