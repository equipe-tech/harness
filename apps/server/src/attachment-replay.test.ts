import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Redacted, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { access, selection, setup, upload, watch } from './attachments.fixture.ts'

test('continues a thread after its provider rejects a truncated PNG', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const requests: Array<ReadonlyArray<{ text: string; names: ReadonlyArray<string> }>> = []

      const { rpc, id, url, store } = yield* setup((request) => {
        const messages = request.messages.flatMap((message) =>
          message._tag === 'UserMessage'
            ? [{ text: message.text, names: message.attachments.map(({ name }) => name) }]
            : [],
        )

        requests.push(messages)

        return messages.some(({ names }) => names.includes('broken.png'))
          ? Stream.fail(new ProviderError({ reason: 'ImageRejected', message: 'Invalid PNG.' }))
          : Stream.make(assistantText('Seen.'), responseEnded())
      })

      const broken = yield* rpc.UploadAttachment({
        ...upload,
        name: 'broken.png',
        bytes: upload.bytes.slice(0, 8),
      })

      const fixed = yield* rpc.UploadAttachment({ ...upload, name: 'fixed.png' })

      const submit = (text: string, attachmentIds: ReadonlyArray<AttachmentId>) =>
        rpc.SubmitThreadInput({ id, text, inputId: InputId.make(text), attachmentIds })

      yield* submit('Read the broken image.', [broken.id])

      const first = yield* watch(url, id).pipe(
        Stream.filter(({ status }) => status === 'Done' || status === 'Failed'),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
      )

      if (first?.status !== 'Done') {
        return { first, requests, history: yield* store.read(id) }
      }

      yield* submit('Read this corrected image.', [fixed.id])

      yield* watch(url, id).pipe(
        Stream.filter(
          ({ timeline }) =>
            timeline.filter((entry) => entry._tag === 'Message' && entry.role === 'Assistant')
              .length === 2,
        ),
        Stream.runHead,
      )

      return { first, requests, history: yield* store.read(id) }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('10 seconds')),
  )

  expect(observed.first?.status).toBe('Done')

  expect(observed.first?.timeline.filter(({ _tag }) => _tag === 'AttachmentsWithheld')).toEqual([
    { _tag: 'AttachmentsWithheld', sequence: 3, names: ['broken.png'] },
  ])

  expect(observed.requests.map((request) => request.flatMap(({ names }) => names))).toEqual([
    ['broken.png'],
    [],
    ['fixed.png'],
  ])

  expect(observed.requests[2]?.[0]?.text).toContain('broken.png')

  expect(
    observed.history.map(({ _tag }) => _tag).filter((tag) => tag === 'AttachmentsWithheld'),
  ).toEqual(['AttachmentsWithheld'])
})

test('replays only the attachment name after switching to a text model', async () => {
  const requests: Array<ReadonlyArray<unknown>> = []

  await Effect.runPromise(
    Effect.gen(function* () {
      const { rpc, id, url } = yield* setup((request) => {
        requests.push(request.messages)

        return Stream.make(assistantText('Seen.'), responseEnded())
      })

      const attachment = yield* rpc.UploadAttachment(upload)

      yield* rpc.SubmitThreadInput({
        id,
        inputId: InputId.make('with-image'),
        text: 'Read.',
        attachmentIds: [attachment.id],
      })

      yield* watch(url, id).pipe(
        Stream.filter(({ status }) => status === 'Done'),
        Stream.runHead,
      )

      yield* rpc.UpdateThreadSettings({ ...selection, id, model: 'fixture-text' })

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('after-switch'), text: 'Continue.' })

      yield* watch(url, id).pipe(
        Stream.filter(({ status, timeline }) => status === 'Done' && timeline.length === 4),
        Stream.runHead,
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('10 seconds')),
  )

  expect(requests[0]?.[0]).toMatchObject({ attachments: [imageAttachment] })

  expect(requests[1]?.[0]).toMatchObject({
    attachments: [],
    text: expect.stringContaining(upload.name),
  })
})

test('runs text when attachment upload registration is unavailable', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const { database, rpc, id, url } = yield* setup()
      using sqlite = new Database(database)

      sqlite.run('CREATE VIEW attachment_uploads AS SELECT 1 AS unrelated')

      const unavailable = yield* rpc.UploadAttachment(upload).pipe(Effect.flip)

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('text-only'), text: 'Continue.' })

      const detail = yield* watch(url, id).pipe(
        Stream.filter(({ status }) => status === 'Done'),
        Stream.runHead,
      )

      return { unavailable: unavailable.reason, detail: Option.getOrThrow(detail) }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('10 seconds')),
  )

  expect(result.unavailable).toBe('Unavailable')

  expect(result.detail.timeline.at(-1)).toMatchObject({
    _tag: 'Message',
    role: 'Assistant',
    text: 'Seen.',
  })
})

test('keeps the lower HTTP body limit on non-upload RPCs', async () => {
  const status = await Effect.runPromise(
    Effect.gen(function* () {
      const { url, rpc } = yield* setup()

      const attachment = yield* rpc.UploadAttachment({
        ...upload,
        bytes: new Uint8Array(90_000).map((_, i) => upload.bytes[i] ?? 0),
      })

      const oversized = yield* Effect.promise(() =>
        fetch(new URL(workspaceRpcPath, url), {
          method: 'POST',
          headers: { Origin: url.origin, Authorization: `Bearer ${Redacted.value(access)}` },
          body: '[]' + ' '.repeat(90_000),
        }),
      )

      return { stored: attachment.size, rejected: oversized.status }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('10 seconds')),
  )

  expect(status).toEqual({ stored: 90_000, rejected: 413 })
})
