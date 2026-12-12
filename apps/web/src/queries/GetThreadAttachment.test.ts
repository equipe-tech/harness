import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { RpcGroup } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Query } from 'effect/ui'

import {
  imageAttachment,
  imageUpload,
} from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { workspaceHttp } from '../workspace-rpc.test-utils.ts'
import { UploadImage } from '../workspace/components/Composer.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { GetThread } from './GetThread.ts'
import { GetThreadAttachment } from './GetThreadAttachment.ts'

const id = ThreadId.make('image-sender')
const other = ThreadId.make('other')
const request = { id, attachmentId: imageAttachment.id }
const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })

const thread = (threadId: ThreadId): ThreadDetail => ({
  id: threadId,
  title: 'Images',
  project: '/work',
  projectName: 'work',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 1,
  runStartedAt: null,
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
  timeline: [
    {
      _tag: 'Message',
      sequence: 1,
      role: 'User',
      text: '',
      sentAt: null,
      attachments: [
        threadId === id ? imageAttachment : { ...imageAttachment, sha256: 'a'.repeat(64) },
      ],
    },
  ],
})

const attachments = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) => rpc._tag === 'UploadAttachment' || rpc._tag === 'GetThreadAttachment',
  ),
)

const client = WorkspaceClient.layer.pipe(
  Layer.provide(workspaceHttp(attachments)),
  Layer.provide(
    attachments.toLayer({
      UploadAttachment: () => Effect.succeed(imageAttachment),
      GetThreadAttachment: ({ id: target }) =>
        target === 'authorized'
          ? Effect.succeed({ attachment: imageAttachment, bytes: imageUpload.bytes })
          : Effect.fail(new WorkspaceError({ reason: 'Unauthorized' })),
    }),
  ),
)

const session = Layer.mergeAll(
  Query.layer(),
  UploadImage.layer,
  GetThreadAttachment.layer,
  GetThread.toLayer((args) => Stream.succeed(thread(args.id)).pipe(Stream.concat(Stream.never))),
).pipe(Layer.provide(client))

const watch = Effect.fnUntraced(function* (threadId: ThreadId, preview = false) {
  const args = { id: threadId, preview }

  yield* GetThread.changes(args).pipe(
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  )

  yield* GetThread.get(args)
})

test('a recent upload still requires authorization even with matching live detail', async () => {
  await Effect.gen(function* () {
    yield* UploadImage.make({ file }).effect

    yield* watch(id)

    yield* watch(other)

    const mismatch = yield* GetThreadAttachment.get({ ...request, id: other }).pipe(Effect.flip)

    expect(mismatch.reason).toBe('Unauthorized')

    expect((yield* GetThreadAttachment.get(request).pipe(Effect.flip)).reason).toBe('Unauthorized')

    const blob = yield* GetThreadAttachment.get({ ...request, id: ThreadId.make('authorized') })

    expect(blob.type).toBe('image/png')
    expect(yield* Effect.promise(() => blob.bytes())).toEqual(new Uint8Array(imageUpload.bytes))
  }).pipe(Effect.scoped, Effect.provide(session), Effect.runPromise)
})

test('preview detail alone cannot authorize a recent upload', async () => {
  await Effect.gen(function* () {
    yield* UploadImage.make({ file }).effect

    yield* watch(id, true)

    expect((yield* GetThreadAttachment.get(request).pipe(Effect.flip)).reason).toBe('Unauthorized')
  }).pipe(Effect.scoped, Effect.provide(session), Effect.runPromise)
})

test('expired uploads require a thread-scoped read even with a matching message', async () => {
  await Effect.gen(function* () {
    yield* UploadImage.make({ file }).effect

    yield* TestClock.adjust('6 minutes')

    yield* watch(id)

    expect((yield* GetThreadAttachment.get(request).pipe(Effect.flip)).reason).toBe('Unauthorized')
  }).pipe(
    Effect.scoped,
    Effect.provide(session),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  )
})

test('a different session cannot use the previous session’s upload', async () => {
  await UploadImage.make({ file }).effect.pipe(Effect.provide(session), Effect.runPromise)

  await Effect.gen(function* () {
    yield* watch(id)

    expect((yield* GetThreadAttachment.get(request).pipe(Effect.flip)).reason).toBe('Unauthorized')
  }).pipe(Effect.scoped, Effect.provide(session), Effect.runPromise)
})
