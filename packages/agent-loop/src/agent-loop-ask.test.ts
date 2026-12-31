import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer, Stream } from 'effect'

import {
  agentLoopLayer,
  loopLayer,
  responseEnded,
  runWithDelegation,
  runWithLoop,
  scriptedProvider,
  stop,
  submitAndRead,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { cancelSavedRun } from './run-cancellation.ts'
import { TaskDelegation } from './task-delegation.ts'
import { projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const firstResponse = () =>
  Stream.make(
    toolCall('ask', 'ask-color', {
      questions: [{ question: 'Which color?', options: [{ label: 'blue' }, { label: 'green' }] }],
    }),
    toolCall('ask', 'ask-size', { questions: [{ question: 'Which size?' }] }),
    toolCall('exec', 'sample', { code: 'await tools.sample({})' }),
    { ...responseEnded('ToolUse'), timing: { timeToFirstTokenMs: 37, generationMs: 215 } },
  )

test('parks one question, finishes sibling tools, and submits the answer once to the same run', async () => {
  const provider = scriptedProvider([firstResponse, stop])
  const sample = testTool('sample', { lockMode: 'none', run: () => Effect.succeed('sampled') })
  const inputId = InputId.make('answer-color')

  await runWithLoop(
    provider.layer,
    [sample],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Help me pick.', 'Interrupt')

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(1)

      expect(yield* store.read(thread)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            _tag: 'ResponseEnded',
            timing: { timeToFirstTokenMs: 37, generationMs: 215 },
          }),
          expect.objectContaining({
            _tag: 'QuestionAsked',
            toolCallId: 'ask-color',
            questions: [
              {
                question: 'Which color?',
                field: 'SingleChoice',
                options: [{ label: 'blue' }, { label: 'green' }],
              },
            ],
          }),
          expect.objectContaining({
            _tag: 'ToolCallFinished',
            toolCallId: 'ask-size',
            outcome: expect.objectContaining({ _tag: 'Failed' }),
          }),
          expect.objectContaining({
            _tag: 'ToolCallFinished',
            nested: expect.objectContaining({ line: 1 }),
            outcome: { _tag: 'Completed', content: 'sampled' },
          }),
          expect.objectContaining({
            _tag: 'ToolCallFinished',
            toolCallId: 'sample',
            outcome: { _tag: 'Completed', content: 'Script completed.\nsampled' },
          }),
        ]),
      )

      expect(yield* loop.submit(thread, 'green', 'FollowUp', inputId)).toBe(inputId)

      const answered = yield* store.read(thread)

      expect(yield* loop.submit(thread, 'green', 'Interrupt', inputId)).toBe(inputId)
      expect(yield* store.read(thread)).toEqual(answered)

      yield* loop.run(thread)

      const resumed = provider.requestAt(1)

      expect(resumed.runId).toBe(provider.requestAt(0).runId)

      expect(resumed.messages).toMatchObject([
        { _tag: 'UserMessage', attachments: [], mentions: [], text: 'Help me pick.' },
        { _tag: 'ModelResponse' },
        {
          _tag: 'ToolResult',
          toolCallId: 'ask-color',
          outcome: { _tag: 'Completed', content: 'green' },
        },
        { _tag: 'ToolResult', toolCallId: 'ask-size', outcome: { _tag: 'Failed' } },
        {
          _tag: 'ToolResult',
          toolCallId: 'sample',
          outcome: { _tag: 'Completed', content: 'Script completed.\nsampled' },
        },
      ])
    }),
  )
})

const askOnce = () =>
  Stream.make(
    toolCall('ask', 'ask-place', { questions: [{ question: 'Where?' }] }),
    responseEnded('ToolUse'),
  )

const askDecision = () =>
  Stream.make(
    toolCall('ask', 'ask-decision', {
      questions: [{ question: 'Which format?', decision: true, replaces: 3 }],
    }),
    responseEnded('ToolUse'),
  )

test('parks a coordinator question with a proposed replacement but no confirmation', async () => {
  const saved = await runWithDelegation(
    scriptedProvider([askDecision]),
    TaskDelegation.layer(),
    submitAndRead('Pick a format.'),
  )

  expect(projectPendingQuestion(saved)).toMatchObject({
    toolCallId: 'ask-decision',
    questions: [
      { question: 'Which format?', field: 'ShortText', options: [], decision: true, replaces: 3 },
    ],
  })
})

test.each(['worker', 'side chat'] as const)(
  'refuses a decision marker at execution in a %s and still accepts previews',
  async (kind) => {
    const provider = scriptedProvider([
      () =>
        Stream.make(
          toolCall('ask', 'ask-decision', {
            questions: [{ question: 'Which format?', decision: true }],
          }),
          toolCall('ask', 'ask-preview', {
            questions: [{ question: 'Which panel?', preview: 'A panel' }],
          }),
          responseEnded('ToolUse'),
        ),
    ])

    const layer =
      kind === 'worker'
        ? loopLayer(provider.layer, [])
        : agentLoopLayer({
            provider: provider.layer,
            settings: {
              model: 'stub',
              thinking: 'low',
              speed: 'fast',
              systemPrompt: 'Fixture prompt',
              sideChat: 'Edits',
            },
          }).pipe(Layer.provide(TaskDelegation.layer()))

    const saved = await submitAndRead('Pick a panel.').pipe(
      Effect.provide(layer),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )

    expect(saved).toContainEqual(
      expect.objectContaining({
        _tag: 'ToolCallFinished',
        toolCallId: 'ask-decision',
        outcome: expect.objectContaining({ _tag: 'Failed' }),
      }),
    )

    expect(projectPendingQuestion(saved)).toMatchObject({
      toolCallId: 'ask-preview',
      questions: [{ question: 'Which panel?', preview: 'A panel' }],
    })
  },
)

test('recovers without finishing a pending question and gives it a cancelled result on Stop', async () => {
  const provider = scriptedProvider([askOnce])

  await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Pick a place.', 'Interrupt')

      yield* loop.run(thread)

      const waiting = yield* store.read(thread)
      const question = projectPendingQuestion(waiting)

      expect(question).toMatchObject({
        toolCallId: 'ask-place',
        questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
      })

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(1)
      expect(yield* store.read(thread)).toEqual(waiting)

      yield* cancelSavedRun(thread, provider.requestAt(0).runId)

      const cancelled = yield* store.read(thread)

      expect(projectPendingQuestion(cancelled)).toBeUndefined()

      expect(cancelled.slice(waiting.length)).toMatchObject([
        { _tag: 'ToolCallFinished', toolCallId: 'ask-place', outcome: { _tag: 'Cancelled' } },
        { _tag: 'RunCancelled', runId: provider.requestAt(0).runId },
      ])
    }),
  )
})

test('rolls back the answer receipt if the tool result cannot be committed', async () => {
  const provider = scriptedProvider([askOnce])
  const id = InputId.make('place-retry')

  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-answer-' })
      const database = join(directory, 'threads.sqlite')

      yield* Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, 'Pick a place.', 'Interrupt')

        yield* loop.run(thread)

        const before = yield* store.read(thread)

        using sql = new Database(database)

        sql.run(`CREATE TRIGGER refuse_answer BEFORE INSERT ON thread_events
        WHEN json_extract(NEW.payload, '$._tag') = 'ToolCallFinished'
        BEGIN SELECT RAISE(ABORT, 'answer result refused'); END`)

        const rejected = yield* Effect.flip(loop.submit(thread, 'Oslo', 'Interrupt', id))

        expect(rejected).toMatchObject({ _tag: 'ThreadStoreError', operation: 'append' })
        expect(yield* store.read(thread)).toEqual(before)

        sql.run('DROP TRIGGER refuse_answer')

        expect(yield* loop.submit(thread, 'Oslo', 'Interrupt', id)).toBe(id)

        expect((yield* store.read(thread)).slice(before.length)).toMatchObject([
          { _tag: 'QuestionAnswered', inputId: id, text: 'Oslo' },
          {
            _tag: 'ToolCallFinished',
            toolCallId: 'ask-place',
            outcome: { _tag: 'Completed', content: 'Oslo' },
          },
        ])
      }).pipe(Effect.provide(loopLayer(provider.layer, [], database)))
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )
})

test('exposes ask beside exec but does not expose it inside the cell', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'check-cell', { code: 'text(typeof tools.ask)' }),
        toolCall('ask', 'ask-model', { questions: [{ question: 'Ready?' }] }),
        responseEnded('ToolUse'),
      ),
  ])

  const reserved = testTool('ask', {
    lockMode: 'none',
    run: () => Effect.succeed('should not be callable'),
  })

  const saved = await Effect.runPromise(
    submitAndRead('Check available tools.').pipe(
      Effect.provide(loopLayer(provider.layer, [reserved])),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(projectPendingQuestion(saved)).toMatchObject({
    toolCallId: 'ask-model',
    questions: [{ question: 'Ready?' }],
  })

  expect(saved).toContainEqual(
    expect.objectContaining({
      _tag: 'ToolCallFinished',
      toolCallId: 'check-cell',
      outcome: { _tag: 'Completed', content: 'Script completed.\nundefined' },
    }),
  )
})

test('rejects a continuation while a question waits and leaves the history unchanged', async () => {
  const provider = scriptedProvider([askOnce])

  const { rejection, before, after } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Help me pick.', 'Interrupt')

      yield* loop.run(thread)

      const before = yield* store.read(thread)

      const rejection = yield* loop
        .requestContinuation(thread, InputId.make('continue-during-question'))
        .pipe(Effect.flip)

      return { rejection, before, after: yield* store.read(thread) }
    }),
  )

  expect(projectPendingQuestion(before)?.toolCallId).toBe(ToolCallId.make('ask-place'))
  expect(rejection._tag).toBe('ContinuationRejected')
  expect(after).toEqual(before)
})
