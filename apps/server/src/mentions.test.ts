import { beforeAll, expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { replyText } from '@harness/contracts/question'
import { Deferred, Effect, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { selection, setup, upload } from './attachments.fixture.ts'

const fileLabel = '@docs/screen notes.md'
const text = `  😀 calibration.png is the screen from ${fileLabel}.`
const dismissed = { _tag: 'Dismissed' } as const

const scenario = Effect.gen(function* () {
  const requested = yield* Deferred.make<ModelRequest>()

  const {
    rpc,
    store,
    threads,
    id,
    other: existing,
    waiting,
    directory,
  } = yield* setup((request) =>
    Stream.fromEffect(Deferred.succeed(requested, request)).pipe(
      Stream.drain,
      Stream.concat(Stream.make(assistantText('Seen.'), responseEnded())),
    ),
  )

  const attachment = yield* rpc.UploadAttachment(upload)
  const other = yield* rpc.UploadAttachment({ ...upload, name: 'other.png' })

  const image = (start: number, end: number, attachmentId = attachment.id): Mention => ({
    start,
    end,
    target: { _tag: 'Image', attachmentId },
  })

  const fileStart = text.indexOf(fileLabel)

  const mentions: ReadonlyArray<Mention> = [
    image(5, 20),
    {
      start: fileStart,
      end: fileStart + fileLabel.length,
      target: { _tag: 'File', path: 'docs/screen notes.md' },
    },
  ]

  const request = {
    id,
    inputId: InputId.make('mentioned'),
    text,
    attachmentIds: [attachment.id],
    mentions,
  }

  const create = {
    ...selection,
    project: directory,
    checkout: { _tag: 'Current' as const },
    inputId: InputId.make('new-mentioned'),
    text,
    attachmentIds: [attachment.id],
    mentions,
  }

  const rejected = yield* Effect.all({
    label: rpc.SubmitThreadInput({ ...request, mentions: [image(4, 20)] }).pipe(Effect.flip),
    bounds: rpc.SubmitThreadInput({ ...request, mentions: [image(20, 40)] }).pipe(Effect.flip),
    foreign: rpc
      .SubmitThreadInput({ ...request, text: 'other.png', mentions: [image(0, 9, other.id)] })
      .pipe(Effect.flip),
    implicitAnswer: rpc
      .SubmitThreadInput({
        id: waiting,
        inputId: InputId.make('implicit-answer'),
        text: 'calibration.png',
        mentions: [image(0, 15)],
      })
      .pipe(Effect.flip),
    explicitAnswer: rpc
      .SubmitThreadInput({
        id: waiting,
        inputId: InputId.make('explicit-answer'),
        text: replyText([{ question: 'Which color?', field: 'ShortText', options: [] }], dismissed),
        mentions: [image(4, 8)],
        answer: { toolCallId: ToolCallId.make('ask'), reply: dismissed },
      })
      .pipe(Effect.flip),
    creation: rpc.CreateThread({ ...create, mentions: [image(4, 20)] }).pipe(Effect.flip),
    creationWithoutImage: rpc.CreateThread({ ...create, attachmentIds: [] }).pipe(Effect.flip),
    creationWithWorker: rpc
      .CreateThread({
        ...create,
        text: '@Quote',
        attachmentIds: [],
        mentions: [{ start: 0, end: 6, target: { _tag: 'Worker', thread: id } }],
      })
      .pipe(Effect.flip),
  })

  const before = { history: yield* store.read(id), waiting: yield* store.read(waiting) }
  const noThread = yield* threads.createdBy(create.inputId)

  yield* rpc.SubmitThreadInput(request)

  const sent = yield* Deferred.await(requested)

  const created = yield* rpc.CreateThread(create)

  const references = {
    text: '@A @B',
    mentions: [
      { start: 0, end: 2, target: { _tag: 'Thread', thread: ThreadId.make('unknown') } },
      { start: 3, end: 5, target: { _tag: 'Group', group: 'missing' } },
    ],
  } as const

  yield* rpc.SubmitThreadInput({ ...references, id: existing, inputId: InputId.make('reference') })

  const started = yield* rpc.CreateThread({
    ...create,
    ...references,
    attachmentIds: [],
    inputId: InputId.make('new-reference'),
  })

  return {
    rejected,
    before,
    noThread,
    sent,
    mentions,
    detail: yield* rpc.GetThread({ id }),
    history: yield* store.read(id),
    createdHistory: yield* store.read(created),
    references: [yield* store.read(existing), yield* store.read(started)],
  }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(scenario)
})

test('rejects an invalid mention or a mention in an answer as invalid input without recording it', () => {
  const { rejected, before, noThread } = observed

  expect(Object.values(rejected).map(({ reason }) => reason)).toEqual(
    Array.from({ length: 8 }, () => 'InvalidInput'),
  )

  expect(before.history).toEqual([])
  expect(before.waiting.map(({ _tag }) => _tag)).toEqual(['QuestionAsked'])
  expect(Option.isNone(noThread)).toBe(true)
})

test('records the exact text with its image and file mentions and sends the model that plain text', () => {
  const { sent, mentions, detail, history, createdHistory } = observed

  expect(sent.messages[0]).toMatchObject({ _tag: 'UserMessage', text })

  expect(detail.timeline).toContainEqual(expect.objectContaining({ role: 'User', text, mentions }))

  for (const events of [history, createdHistory]) {
    expect(events.filter(({ _tag }) => _tag === 'InputQueued')).toMatchObject([{ text, mentions }])
  }
})

test('stores thread and group mentions without a lookup on both submission paths', () => {
  for (const events of observed.references) {
    expect(events[0]).toMatchObject({
      text: '@A @B',
      mentions: [
        { target: { _tag: 'Thread', thread: 'unknown' } },
        { target: { _tag: 'Group', group: 'missing' } },
      ],
    })
  }
})
