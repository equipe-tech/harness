import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import {
  imageAttachment,
  imageSha256,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { recordPlans, threadScans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import { openEventDatabase } from '../../../packages/agent-loop/src/event-schema.ts'
import { eventWriter } from '../../../packages/agent-loop/src/event-writer.ts'
import { readSentAttachment } from './sent-attachment.ts'

test('looks for a sent image among the inputs of the thread only', () =>
  Effect.gen(function* () {
    const { sql } = yield* openEventDatabase(':memory:')
    const { transformer, plans } = recordPlans()
    const id = ThreadId.make('sender')

    yield* eventWriter(sql)(id, {
      _tag: 'InputQueued',
      inputId: InputId.make('without-image'),
      text: 'No image.',
      delivery: 'FollowUp',
      attachments: [],
      mentions: [],
    })

    const missing = yield* readSentAttachment(
      sql,
      ':memory:',
      true,
    )({ id, attachmentId: imageAttachment.id }).pipe(
      Effect.provideService(Statement.CurrentTransformer, transformer),
      Effect.flip,
    )

    expect(missing).toMatchObject({ reason: 'NotFound' })

    const plan = yield* plans(sql)

    expect(plan.join('\n')).toContain('thread_events_input_receipt')
    expect(threadScans(plan)).toEqual([])
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('reads a cell image only through the tool result of its own thread', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const filename = join(directory, 'threads.sqlite')
    const { sql } = yield* openEventDatabase(filename)
    const id = ThreadId.make('viewer')
    const attachmentId = imageAttachment.id

    yield* fs.makeDirectory(`${filename}.attachments`, { mode: 0o700 })

    yield* fs.writeFile(`${filename}.attachments/${imageSha256}`, imageUpload.bytes)

    const { sequence } = yield* eventWriter(sql)(id, {
      _tag: 'ToolCallFinished',
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('script'),
      outcome: { _tag: 'Completed', content: '' },
      cellDelivery: {
        cellId: CellId.make('cell'),
        status: 'Collected',
        images: [imageAttachment],
      },
    })

    const read = readSentAttachment(sql, filename, true)
    const found = yield* read({ id, attachmentId, sequence })

    expect(found.attachment).toEqual(imageAttachment)
    expect(Buffer.from(found.bytes)).toEqual(imageUpload.bytes)

    yield* eventWriter(sql)(id, {
      _tag: 'InputQueued',
      inputId: InputId.make('with-image'),
      text: 'The same image.',
      delivery: 'FollowUp',
      attachments: [imageAttachment],
      mentions: [],
    })

    const withoutImages = yield* eventWriter(sql)(id, {
      _tag: 'ToolCallFinished',
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('silent'),
      outcome: { _tag: 'Completed', content: '' },
    })

    expect((yield* read({ id, attachmentId })).attachment).toEqual(imageAttachment)

    const refused = yield* Effect.all([
      Effect.flip(read({ id, attachmentId, sequence: withoutImages.sequence })),
      Effect.flip(read({ id: ThreadId.make('other'), attachmentId, sequence })),
      Effect.flip(read({ id, attachmentId, sequence: sequence + 1 })),
      Effect.flip(read({ id, attachmentId: AttachmentId.make('b'.repeat(64)), sequence })),
    ])

    expect(refused.map(({ reason }) => reason)).toEqual([
      'NotFound',
      'NotFound',
      'NotFound',
      'NotFound',
    ])
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
