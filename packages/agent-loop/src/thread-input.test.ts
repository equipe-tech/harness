import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { Effect } from 'effect'

import { runWithLoop, scriptedProvider, stop, thread } from './agent-loop.fixture.ts'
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

test('accepts a finished worker of the addressed coordinator and sends its thread ID to the model', async () => {
  const runId = RunId.make('delegating')
  const toolCallId = ToolCallId.make('delegate')
  const text = 'Ask @Quote again'
  const provider = scriptedProvider([stop])

  const result = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* store.appendBatch(thread, [
        {
          _tag: 'TaskDelegated',
          runId,
          toolCallId,
          worker: ThreadId.make('own-worker'),
          task: 'Run the reopen test.',
        },
        { _tag: 'TaskFinished', runId, toolCallId },
      ])

      const submit = (inputId: string, worker: string) =>
        loop.submit(thread, text, 'Interrupt', InputId.make(inputId), [], undefined, undefined, [
          { start: 4, end: 10, target: { _tag: 'Worker', thread: ThreadId.make(worker) } },
        ])

      const foreign = yield* Effect.flip(submit('foreign', 'foreign-worker'))
      const own = yield* submit('own', 'own-worker')

      yield* loop.run(thread)

      return { foreign, own, events: yield* store.read(thread) }
    }),
  )

  expect(result.foreign).toMatchObject({ _tag: 'InvalidMentions' })
  expect(result.own).toBe(InputId.make('own'))

  expect(result.events.filter(({ _tag }) => _tag === 'InputQueued')).toMatchObject([
    { inputId: 'own', text },
  ])

  expect(provider.requestAt(0).messages).toMatchObject([
    {
      _tag: 'UserMessage',
      text: `${text}\n\n["@Quote" is your worker own-worker. Call message_worker with this ID to reach it.]`,
    },
  ])
})
