import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId, attachmentSizeLimit } from '@harness/contracts/input-attachment'
import { WorkspaceRpc, workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, FileSystem, Layer, Option, Redacted, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  imageAttachment,
  imageSha256,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { localProjectFolders } from './project-folders.ts'
import { serveWorkspace } from './server.ts'
import { threadCreationLayer } from './thread-creation.ts'
import { threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'

const models = [
  {
    id: 'fixture-vision',
    name: 'Vision',
    provider: 'Codex',
    imageInput: true,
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

const selection = { model: 'fixture-vision', thinking: 'off', speed: 'standard' }
const upload = { ...imageUpload, bytes: new Uint8Array(imageUpload.bytes) }
const invalidId = AttachmentId.make('0'.repeat(64))
const access = Redacted.make('attachment-rpc-fixture')

const client = (url: URL) =>
  RpcClient.make(WorkspaceRpc).pipe(
    Effect.provide(
      RpcClient.layerProtocolHttp({ url: new URL(workspaceRpcPath, url).href }).pipe(
        Layer.provide([
          RpcSerialization.layerJson,
          Layer.effect(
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
          ).pipe(Layer.provide(FetchHttpClient.layer)),
        ]),
      ),
    ),
  )

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: 'harness-attachment-rpc-' }),
  )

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
      toolMode: 'direct',
    })

  const id = yield* create()
  const other = yield* create('fixture-text')
  const waiting = yield* create()
  const waitingRun = RunId.make('waiting')

  yield* store.append(waiting, {
    _tag: 'QuestionAsked',
    runId: waitingRun,
    toolCallId: ToolCallId.make('ask'),
    question: 'Which color?',
    options: [],
  })

  yield* threads.addProject(directory)

  const sent = yield* Deferred.make<void>()

  const providers = () =>
    Layer.succeed(ModelProvider, {
      models,
      stream: () =>
        Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(
          Stream.drain,
          Stream.concat(Stream.make(assistantText('Seen.'), responseEnded())),
        ),
    })

  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database),
    folders: localProjectFolders(models).pipe(Layer.provide([catalog, BunServices.layer])),
    execution: threadExecutionLayer(database, providers, catalog).pipe(
      Layer.provide(BunServices.layer),
    ),
    creation: threadCreationLayer(providers).pipe(Layer.provide([catalog, BunServices.layer])),
  })

  const rpc = yield* client(url)

  return { fs, directory, images, threads, store, id, other, waiting, waitingRun, sent, rpc, url }
})

const scenario = Effect.gen(function* () {
  const { fs, directory, images, threads, store, id, other, waiting, waitingRun, sent, rpc, url } =
    yield* setup

  const attachment = yield* rpc.UploadAttachment(upload)
  const repeatedUpload = yield* rpc.UploadAttachment({ ...upload, name: 'later-name.png' })

  const missing = yield* rpc
    .GetThreadAttachment({ id, attachmentId: attachment.id })
    .pipe(Effect.flip)

  const request = {
    id,
    inputId: InputId.make('with-image'),
    text: 'Read this image.',
    attachmentIds: [attachment.id],
  }

  const create = {
    ...selection,
    project: directory,
    checkout: { _tag: 'Current' as const },
    inputId: InputId.make('new-with-image'),
    text: 'New chat.',
    attachmentIds: [attachment.id],
  }

  const unknown = yield* rpc
    .SubmitThreadInput({ ...request, attachmentIds: [invalidId] })
    .pipe(Effect.flip)

  const tooMany = yield* rpc
    .SubmitThreadInput({
      ...request,
      attachmentIds: Array.from({ length: 5 }, () => attachment.id),
    })
    .pipe(Effect.flip)

  const unsupported = yield* rpc.SubmitThreadInput({ ...request, id: other }).pipe(Effect.flip)
  const answer = yield* rpc.SubmitThreadInput({ ...request, id: waiting }).pipe(Effect.flip)
  const initial = yield* store.read(id)
  const otherHistory = yield* store.read(other)
  const waitingHistory = yield* store.read(waiting)

  const invalidCreation = yield* rpc
    .CreateThread({ ...create, attachmentIds: [invalidId] })
    .pipe(Effect.flip)

  const noThread = yield* threads.createdBy(create.inputId)
  const receipt = yield* rpc.SubmitThreadInput(request)

  yield* Deferred.await(sent)

  const sameReceipt = yield* rpc.SubmitThreadInput(request)
  const changed = yield* rpc.SubmitThreadInput({ ...request, attachmentIds: [] }).pipe(Effect.flip)
  const saved = yield* rpc.GetThreadAttachment({ id, attachmentId: attachment.id })

  const wrongThread = yield* rpc
    .GetThreadAttachment({ id: other, attachmentId: attachment.id })
    .pipe(Effect.flip)

  const detail = yield* rpc.GetThread({ id })
  const created = yield* rpc.CreateThread(create)

  const createdAttachment = yield* rpc.GetThreadAttachment({
    id: created,
    attachmentId: attachment.id,
  })

  const history = yield* store.read(id)

  const mismatch = yield* rpc
    .UploadAttachment({ ...upload, mediaType: 'image/jpeg' })
    .pipe(Effect.flip)

  const notImage = yield* rpc
    .UploadAttachment({ ...upload, bytes: new Uint8Array([1, 2, 3]) })
    .pipe(Effect.flip)

  const size = yield* rpc
    .UploadAttachment({ ...upload, bytes: new Uint8Array(attachmentSizeLimit + 1) })
    .pipe(Effect.flip)

  const entries = yield* fs.readDirectory(images)
  const directoryMode = (yield* fs.stat(images)).mode & 0o777
  const imageMode = (yield* fs.stat(join(images, imageSha256))).mode & 0o777

  const response = yield* Effect.promise(() =>
    fetch(new URL(workspaceRpcPath, url), {
      method: 'POST',
      headers: { Origin: url.origin },
      body: '[]',
    }),
  )

  return {
    attachment,
    repeatedUpload,
    missing,
    unknown,
    tooMany,
    unsupported,
    answer,
    initial,
    otherHistory,
    waitingHistory,
    waitingRun,
    invalidCreation,
    noThread,
    receipt,
    sameReceipt,
    changed,
    saved,
    wrongThread,
    detail,
    createdAttachment,
    history,
    mismatch,
    notImage,
    size,
    entries,
    directoryMode,
    imageMode,
    unauthorized: response.status,
  }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(scenario)
})

test('publishes one private file per digest and exposes only thread attachments to authorized clients', () => {
  const {
    attachment,
    repeatedUpload,
    missing,
    saved,
    wrongThread,
    detail,
    createdAttachment,
    entries,
    directoryMode,
    imageMode,
    unauthorized,
  } = observed

  expect(attachment).toEqual(imageAttachment)
  expect(repeatedUpload).toEqual(imageAttachment)
  expect(missing.reason).toBe('NotFound')
  expect(wrongThread.reason).toBe('NotFound')
  expect(saved).toEqual({ attachment: imageAttachment, bytes: upload.bytes })
  expect(createdAttachment).toEqual({ attachment: imageAttachment, bytes: upload.bytes })
  expect(unauthorized).toBe(401)

  expect(detail.timeline).toContainEqual(
    expect.objectContaining({
      role: 'User',
      text: 'Read this image.',
      attachments: [imageAttachment],
    }),
  )

  expect(entries).toEqual([imageSha256])
  expect(directoryMode).toBe(0o700)
  expect(imageMode).toBe(0o600)
})

test('returns named upload and submission rejections without recording input', () => {
  const {
    mismatch,
    notImage,
    size,
    unknown,
    tooMany,
    unsupported,
    answer,
    initial,
    otherHistory,
    waitingHistory,
    waitingRun,
    invalidCreation,
    noThread,
  } = observed

  expect(mismatch.reason).toBe('InvalidAttachmentType')
  expect(notImage.reason).toBe('InvalidAttachmentType')
  expect(size.reason).toBe('AttachmentTooLarge')
  expect(unknown.reason).toBe('UnknownAttachment')
  expect(tooMany.reason).toBe('TooManyAttachments')
  expect(unsupported.reason).toBe('ImageInputUnsupported')
  expect(answer.reason).toBe('QuestionAttachmentsUnsupported')
  expect(initial).toEqual([])
  expect(otherHistory).toEqual([])
  expect(waitingHistory).toMatchObject([{ _tag: 'QuestionAsked', runId: waitingRun }])
  expect(invalidCreation.reason).toBe('UnknownAttachment')
  expect(Option.isNone(noThread)).toBe(true)
})

test('returns the saved receipt for the same input and rejects changed attachments', () => {
  const { receipt, sameReceipt, changed, history } = observed

  expect(receipt).toBe(InputId.make('with-image'))
  expect(sameReceipt).toBe(InputId.make('with-image'))
  expect(changed.reason).toBe('InvalidInput')

  expect(history.filter(({ _tag }) => _tag === 'InputQueued')).toMatchObject([
    { attachments: [imageAttachment] },
  ])

  expect(JSON.stringify(history)).not.toContain('base64')
})
