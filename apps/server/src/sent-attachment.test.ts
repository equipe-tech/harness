import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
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
