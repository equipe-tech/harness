import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { Effect } from 'effect'

import { runWithLoop, scriptedProvider, thread } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { imageAttachment } from './attachment.fixture.ts'
import { ThreadStore } from './thread-store.ts'

const mention = (start: number, end: number): Mention => ({
  start,
  end,
  target: { _tag: 'Image', attachmentId: imageAttachment.id },
})

test('keeps a repeated input ID only when its ordered mentions match the saved input', async () => {
  const inputId = InputId.make('mentioned')
  const text = `${imageAttachment.name} shows the bar.`
  const ids = [imageAttachment.id]

  const saved = [mention(0, imageAttachment.name.length)]

  const result = await runWithLoop(
    scriptedProvider([]).layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* store.append(thread, {
        _tag: 'InputQueued',
        inputId,
        text,
        delivery: 'Interrupt',
        attachments: [imageAttachment],
        mentions: saved,
      })

      const submit = (mentions: ReadonlyArray<Mention>) =>
        loop.submit(thread, text, 'Interrupt', inputId, ids, undefined, undefined, mentions)

      return {
        same: yield* submit(saved),
        none: yield* Effect.flip(submit([])),
        moved: yield* Effect.flip(submit([mention(1, imageAttachment.name.length)])),
        events: yield* store.read(thread),
      }
    }),
  )

  expect(result.same).toBe(inputId)
  expect(result.none).toMatchObject({ _tag: 'InputIdConflict', inputId })
  expect(result.moved).toMatchObject({ _tag: 'InputIdConflict', inputId })
  expect(result.events.map(({ _tag }) => _tag)).toEqual(['InputQueued'])
})
