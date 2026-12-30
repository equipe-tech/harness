import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { runWithLoop, scriptedProvider, stop, thread } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { imageAttachment } from './attachment.fixture.ts'
import { projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const delayed = (loop: AgentLoop['Service'], requestedAt: number) =>
  loop.submit(
    thread,
    'Delivery',
    'Interrupt',
    InputId.make('delayed'),
    [],
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    { requestedAt },
  )

test('deferred input leaves an open question for a direct answer', () =>
  runWithLoop(
    scriptedProvider([]).layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const runId = RunId.make('asking')
      const toolCallId = ToolCallId.make('ask')

      yield* store.appendBatch(thread, [
        { _tag: 'InputAccepted', runId, inputId: InputId.make('start') },
        {
          _tag: 'QuestionAsked',
          runId,
          toolCallId,
          questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
        },
      ])

      expect(yield* Effect.flip(delayed(loop, 10))).toMatchObject({
        _tag: 'DeferredInputRefused',
        reason: 'QuestionOpen',
      })

      expect(projectPendingQuestion(yield* store.read(thread))).toMatchObject({ toolCallId })

      yield* loop.submit(thread, 'README', 'Interrupt')

      expect((yield* store.read(thread)).slice(2)).toMatchObject([
        { _tag: 'QuestionAnswered', text: 'README', toolCallId },
        { _tag: 'ToolCallFinished', toolCallId },
      ])
    }),
  ))

test('deferred input respects a Stop at or after the request but not an earlier one', () =>
  runWithLoop(
    scriptedProvider([]).layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const runId = RunId.make('working')

      yield* store.append(thread, { _tag: 'InputAccepted', runId, inputId: InputId.make('start') })

      yield* TestClock.setTime(100)

      yield* loop.cancel(thread, runId)

      for (const requestedAt of [99, 100]) {
        expect(yield* Effect.flip(delayed(loop, requestedAt))).toMatchObject({
          _tag: 'DeferredInputRefused',
          reason: 'Stopped',
        })
      }

      expect((yield* store.read(thread)).map(({ _tag }) => _tag)).toEqual([
        'InputAccepted',
        'RunCancelled',
      ])

      yield* TestClock.setTime(101)

      yield* delayed(loop, 101)

      expect((yield* store.read(thread)).at(-1)).toMatchObject({
        _tag: 'InputQueued',
        text: 'Delivery',
      })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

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
