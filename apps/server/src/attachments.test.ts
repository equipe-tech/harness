import { beforeAll, expect, test } from 'bun:test'
import { symlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId } from '@harness/contracts/ids'
import { AttachmentId, attachmentSizeLimit } from '@harness/contracts/input-attachment'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Option } from 'effect'

import {
  imageAttachment,
  imageSha256,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { selection, setup, upload } from './attachments.fixture.ts'

const invalidId = AttachmentId.make('0'.repeat(64))

const scenario = Effect.gen(function* () {
  const { fs, directory, images, threads, store, id, other, waiting, waitingRun, sent, rpc, url } =
    yield* setup()

  const attachment = yield* rpc.UploadAttachment(upload)

  const repeatedUpload = yield* rpc.UploadAttachment({
    ...upload,
    mediaType: '',
    name: 'later-name.png',
  })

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
    .pipe(Effect.exit)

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

  const changed = yield* rpc
    .SubmitThreadInput({ ...request, attachmentIds: [repeatedUpload.id] })
    .pipe(Effect.flip)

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
  expect(repeatedUpload).toMatchObject({ name: 'later-name.png', sha256: imageSha256 })
  expect(repeatedUpload.id).not.toBe(attachment.id)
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
  expect(tooMany._tag).toBe('Failure')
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

  expect(JSON.stringify(history)).not.toContain(Buffer.from(upload.bytes).toString('base64'))
})

test('repairs a damaged named attachment without reading a link target', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const { fs, images, directory, rpc, id } = yield* setup()
      const attachment = yield* rpc.UploadAttachment(upload)
      const blob = join(images, attachment.sha256)
      const renamed = yield* rpc.UploadAttachment({ ...upload, name: 'final.png' })
      const repeated = yield* rpc.UploadAttachment(upload)

      yield* rpc.SubmitThreadInput({
        id,
        text: 'Read.',
        inputId: InputId.make('repair'),
        attachmentIds: [attachment.id],
      })

      const read = rpc.GetThreadAttachment({ id, attachmentId: attachment.id })
      const changed = Uint8Array.from(upload.bytes, (byte) => byte ^ 1)

      yield* fs.writeFile(blob, changed)

      const corrupted = yield* read.pipe(Effect.flip)

      yield* rpc.UploadAttachment(upload)

      const restored = yield* read.pipe(Effect.result)

      const target = join(directory, 'not-an-upload')

      yield* fs.writeFile(target, upload.bytes)

      yield* fs.remove(blob)

      yield* Effect.promise(() => symlink(target, blob))

      const linked = yield* read.pipe(Effect.result)

      const old = join(images, '.upload-old')
      const newStage = join(images, '.upload-new')

      yield* fs.makeDirectory(old)

      yield* fs.makeDirectory(newStage)

      yield* fs.chmod(images, 0o755)

      yield* Effect.promise(() => utimes(old, new Date(0), new Date(0)))

      yield* rpc.UploadAttachment(upload)

      return {
        renamed,
        repeated,
        attachment,
        corrupted,
        restored,
        linked,
        remaining: (yield* fs.readDirectory(images)).sort(),
        mode: (yield* fs.stat(images)).mode & 0o777,
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('10 seconds')),
  )

  expect(observed.corrupted.reason).toBe('NotFound')
  expect(observed.restored).toMatchObject({ _tag: 'Success', success: { bytes: upload.bytes } })
  expect(observed.linked).toMatchObject({ _tag: 'Failure', failure: { reason: 'NotFound' } })
  expect(observed.repeated).toEqual(observed.attachment)
  expect(observed.renamed).toMatchObject({ name: 'final.png', sha256: observed.attachment.sha256 })
  expect(observed.renamed.id).not.toBe(observed.attachment.id)
  expect(observed.remaining).toEqual(['.upload-new', observed.attachment.sha256])
  expect(observed.mode).toBe(0o700)
})
