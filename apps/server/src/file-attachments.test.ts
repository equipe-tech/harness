import { expect, test } from 'bun:test'
import { dirname } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { fileAttachmentsHeader } from '@harness/contracts/input-attachment'
import { Effect, Layer, Redacted, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pdfWithPages } from '../../../packages/agent-loop/src/pdf.fixture.ts'
import { access, selection, setup, upload, watch } from './attachments.fixture.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

const files = { headers: { [fileAttachmentsHeader]: '1' } }

const note = {
  name: '..notes "v2"].TXT',
  mediaType: 'text/plain;charset=utf-8',
  bytes: new TextEncoder().encode('the code word is heron'),
}

type Seen = { readonly text: string; readonly names: ReadonlyArray<string> }

const recorded = (reject: (messages: ReadonlyArray<Seen>) => boolean = () => false) => {
  const requests: Array<ReadonlyArray<Seen>> = []

  const stream: ModelProvider['Service']['stream'] = ({ messages }) => {
    const seen = messages.flatMap((message) =>
      message._tag === 'UserMessage'
        ? [{ text: message.text, names: message.attachments.map(({ name }) => name) }]
        : [],
    )

    requests.push(seen)

    return reject(seen)
      ? Stream.fail(new ProviderError({ reason: 'ImageRejected', message: 'Invalid PDF.' }))
      : Stream.make(assistantText('Seen.'), responseEnded())
  }

  return { requests, stream }
}

const settled = (url: URL, id: ThreadId, replies: number) =>
  watch(url, id).pipe(
    Stream.filter(
      ({ status, timeline }) =>
        status === 'Failed' ||
        (status === 'Done' &&
          timeline.filter((entry) => entry._tag === 'Message' && entry.role === 'Assistant')
            .length === replies),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  )

const run = <A, E>(
  effect: Effect.Effect<A, E, Effect.Services<ReturnType<typeof setup>> | BunServices.BunServices>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

test('a model without image input gets a readable path that stays valid in later runs and after a restart', async () => {
  const { requests, stream } = recorded()

  await run(
    Effect.gen(function* () {
      const { rpc, url, fs, database, images, other: id } = yield* setup(stream)
      const file = yield* rpc.UploadAttachment(note, files)
      const input = { id, inputId: InputId.make('with-file'), text: 'Read.' }

      yield* rpc.SubmitThreadInput({ ...input, attachmentIds: [file.id] })

      yield* settled(url, id, 1)

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('later'), text: 'And now?' })

      yield* settled(url, id, 2)

      const path = 'path' in file ? file.path : ''

      const reopened = yield* Effect.flatMap(AttachmentStore, (store) => store.find(file.id)).pipe(
        Effect.provide(AttachmentStore.sqlite(database).pipe(Layer.provide(BunServices.layer))),
      )

      expect(file).toMatchObject({ name: note.name, mediaType: 'text/plain', size: 22 })
      expect(dirname(path)).toBe(images)
      expect(path).toEndWith('.txt')
      expect(reopened).toEqual(file)
      expect(yield* fs.readFileString(path)).toBe('the code word is heron')

      const text = `Read.\n\n[Attached file ${JSON.stringify(note.name)} (text/plain, 22 bytes) is saved at: ${JSON.stringify(path)}]`

      expect(requests.map(([first]) => first)).toEqual([
        { text, names: [] },
        { text, names: [] },
      ])

      const saved = yield* rpc.GetThreadAttachment({ id, attachmentId: file.id })

      expect(saved.attachment).toEqual(file)
      expect(saved.bytes).toEqual(note.bytes)
    }),
  )
})

test('a client without file support cannot upload a file and reads its name as text', () =>
  run(
    Effect.gen(function* () {
      const { rpc, url, id } = yield* setup()
      const refused = yield* rpc.UploadAttachment(note).pipe(Effect.flip)
      const image = yield* rpc.UploadAttachment(upload)
      const file = yield* rpc.UploadAttachment(note, files)

      yield* rpc.SubmitThreadInput({
        id,
        inputId: InputId.make('mixed'),
        text: 'Compare.',
        attachmentIds: [image.id, file.id],
      })

      const older = yield* settled(url, id, 1)

      const current = yield* workspaceStream(url, (client) =>
        client.WatchThread(
          { id },
          {
            headers: {
              authorization: `Bearer ${Redacted.value(access)}`,
              [fileAttachmentsHeader]: '1',
            },
          },
        ),
      ).pipe(
        Stream.filter((frame) => frame._tag === 'Detail'),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      )

      expect(refused).toMatchObject({ reason: 'InvalidAttachmentType' })

      expect(older.timeline[0]).toMatchObject({
        text: `Compare.\n\n[Attached file ${JSON.stringify(note.name)}]`,
        attachments: [image],
      })

      expect(current.thread.timeline[0]).toMatchObject({
        text: 'Compare.',
        attachments: [image, file],
      })
    }),
  ))

test('withholds a rejected PDF once and continues by path in the same and the next run', async () => {
  const { requests, stream } = recorded((messages) =>
    messages.some(({ names }) => names.includes('broken.pdf')),
  )

  await run(
    Effect.gen(function* () {
      const { rpc, url, id, store } = yield* setup(stream)

      const pdf = yield* rpc.UploadAttachment(
        { name: 'broken.pdf', mediaType: 'application/pdf', bytes: pdfWithPages(2) },
        files,
      )

      yield* rpc.SubmitThreadInput({
        id,
        inputId: InputId.make('pdf'),
        text: 'Read.',
        attachmentIds: [pdf.id],
      })

      const first = yield* settled(url, id, 1)

      yield* rpc.SubmitThreadInput({ id, inputId: InputId.make('next'), text: 'Continue.' })

      const second = yield* settled(url, id, 2)
      const history = yield* store.read(id)

      expect(pdf).toMatchObject({ pages: 2 })
      expect([first.status, second.status]).toEqual(['Done', 'Done'])

      expect(requests.map((request) => request.map(({ names }) => names))).toEqual([
        [['broken.pdf']],
        [[]],
        [[], []],
      ])

      for (const [message] of requests) {
        expect(message?.text).toContain('is saved at: ')
      }

      expect(history.filter(({ _tag }) => _tag === 'AttachmentsWithheld')).toMatchObject([
        { documents: true },
      ])

      expect(first.timeline.filter(({ _tag }) => _tag === 'AttachmentsWithheld')).toMatchObject([
        { names: ['broken.pdf'] },
      ])
    }),
  )
})

test('keeps the image limit apart from files and rejects an empty file', () =>
  run(
    Effect.gen(function* () {
      const { rpc, id, other } = yield* setup()
      const image = yield* rpc.UploadAttachment(upload)
      const file = yield* rpc.UploadAttachment(note, files)
      const input = { id, inputId: InputId.make('many'), text: 'Read.' }
      const four = Array.from({ length: 4 }, () => image.id)
      const ids = [...four, file.id, file.id]

      const empty = yield* rpc
        .UploadAttachment({ ...note, bytes: new Uint8Array() }, files)
        .pipe(Effect.flip)

      const fifth = yield* rpc
        .SubmitThreadInput({ ...input, attachmentIds: [...four, image.id] })
        .pipe(Effect.flip)

      const unsupported = yield* rpc
        .SubmitThreadInput({ ...input, id: other, attachmentIds: [file.id, image.id] })
        .pipe(Effect.flip)

      expect(empty).toMatchObject({ reason: 'InvalidAttachmentType' })
      expect(fifth).toMatchObject({ reason: 'TooManyAttachments' })
      expect(unsupported).toMatchObject({ reason: 'ImageInputUnsupported' })
      expect(yield* rpc.SubmitThreadInput({ ...input, attachmentIds: ids })).toBe(input.inputId)
    }),
  ))

test('answers and agent settings keep their rules when a file is attached', () =>
  run(
    Effect.gen(function* () {
      const { rpc, waiting, directory } = yield* setup()
      const file = yield* rpc.UploadAttachment(note, files)

      const answer = yield* rpc
        .SubmitThreadInput({
          id: waiting,
          inputId: InputId.make('answer'),
          text: 'Blue',
          attachmentIds: [file.id],
        })
        .pipe(Effect.flip)

      const created = yield* rpc.CreateThread({
        ...selection,
        model: 'fixture-text',
        project: directory,
        checkout: { _tag: 'Current' },
        inputId: InputId.make('new'),
        text: '',
        attachmentIds: [file.id],
      })

      expect(answer).toMatchObject({ reason: 'QuestionAttachmentsUnsupported' })
      expect(created).toBeDefined()
    }),
  ))
