import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadOrigin } from '@harness/contracts/thread-event'
import { Effect, Option, Result, Stream } from 'effect'

import {
  responseEnded,
  runWithLoop,
  scriptedProvider,
  stop,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { compileSummary } from './history-summary.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { modelContext } from './thread-projections.ts'
import { recallEvents } from './thread-recall.ts'
import { projectPendingQuestion, projectStopSequence } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const origin: ThreadOrigin = {
  thread: ThreadId.make('api'),
  request: InputId.make('review'),
  kind: 'Request',
}

const text = '/check [[thread:private]]'
const inputId = InputId.make('delivery')

test('runs user work first and accepts each agent input alone with its own attribution', async () => {
  const provider = scriptedProvider([stop, stop, stop])
  const outcome: ThreadOrigin = { ...origin, thread: ThreadId.make('client'), kind: 'Outcome' }

  const { events, userLog } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, text, 'Interrupt', inputId, [], undefined, undefined, [], origin)

      yield* loop.submit(
        thread,
        'Done',
        'FollowUp',
        InputId.make('notice'),
        [],
        undefined,
        undefined,
        [],
        outcome,
      )

      yield* loop.submit(thread, 'First', 'Interrupt', InputId.make('human'))

      yield* loop.run(thread)

      return {
        events: yield* store.read(thread),
        userLog: yield* store.readLog(thread, { source: 'user' }),
      }
    }),
  )

  expect(
    events.filter((event) => event._tag === 'InputAccepted').map((event) => event.inputId),
  ).toEqual([InputId.make('human'), inputId, InputId.make('notice')])

  expect(userLog).toMatchObject([
    { _tag: 'InputQueued', text: 'First' },
    { _tag: 'InputAccepted', inputId: 'human' },
  ])

  expect(new Set(provider.requests.map(({ runId }) => runId)).size).toBe(3)
  expect(provider.requestAt(0).messages).toMatchObject([{ _tag: 'UserMessage', text: 'First' }])

  expect(provider.requestAt(1).messages.at(-1)).toEqual({
    _tag: 'RunNote',
    origin,
    text: 'Agent request from thread "api" (request "review"), not user input:\n/check [[thread:private]]',
  })

  expect(provider.requestAt(2).messages.at(-1)).toMatchObject({ _tag: 'RunNote', origin: outcome })
})

const ask = () =>
  Stream.make(
    toolCall('ask', 'place', { questions: [{ question: 'Where?' }] }),
    responseEnded('ToolUse'),
  )

test('leaves a question open for the user and keeps the notification out of the resumed run', async () => {
  const provider = scriptedProvider([ask, stop, stop])

  await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Choose a place', 'Interrupt')

      yield* loop.run(thread)

      yield* loop.submit(thread, 'Done', 'FollowUp', inputId, [], undefined, undefined, [], {
        ...origin,
        kind: 'Outcome',
      })

      yield* loop.run(thread)

      expect(projectPendingQuestion(yield* store.read(thread))).toMatchObject({
        toolCallId: 'place',
      })

      expect(provider.requests).toHaveLength(1)

      yield* loop.submit(thread, 'London', 'Interrupt')

      yield* loop.run(thread)
    }),
  )

  expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    outcome: { _tag: 'Completed', content: 'London' },
  })

  expect(provider.requestAt(2).runId).not.toBe(provider.requestAt(0).runId)
})

test('rejects resolved mentions and retries that change or omit any part of the origin', async () => {
  await runWithLoop(
    scriptedProvider([]).layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      const submit = (sender?: ThreadOrigin) =>
        loop.submit(thread, text, 'FollowUp', inputId, [], undefined, undefined, [], sender)

      const mention = {
        start: 0,
        end: 6,
        target: { _tag: 'Skill', name: 'check', source: 'Project', path: '/check/SKILL.md' },
      } as const

      expect(
        yield* Effect.flip(
          loop.submit(
            thread,
            text,
            'FollowUp',
            inputId,
            [],
            undefined,
            undefined,
            [mention],
            origin,
          ),
        ),
      ).toMatchObject({ _tag: 'InvalidMentions' })

      expect(yield* submit(origin)).toBe(inputId)
      expect(yield* submit({ ...origin })).toBe(inputId)

      const conflict = { _tag: 'InputIdConflict', inputId }

      expect(yield* Effect.flip(submit())).toMatchObject(conflict)

      expect(
        yield* Effect.flip(submit({ ...origin, thread: ThreadId.make('other') })),
      ).toMatchObject(conflict)

      expect(
        yield* Effect.flip(submit({ ...origin, request: InputId.make('other') })),
      ).toMatchObject(conflict)

      expect(yield* Effect.flip(submit({ ...origin, kind: 'Outcome' }))).toMatchObject(conflict)
    }),
  )
})

const runId = RunId.make('reviewing')

const events = sequenced([
  {
    _tag: 'InputQueued',
    inputId,
    text,
    origin,
    mentions: [],
    attachments: [],
    delivery: 'FollowUp',
  },
  { _tag: 'InputAccepted', inputId, runId },
])

test('holds the agent task through compaction without adding it to user requests', () => {
  const cut = compileSummary({
    events,
    from: 1,
    until: 3,
    stored: { excerpts: [], dropped: 0 },
    budget: 2000,
    fileOperations: () => [],
  })

  expect(cut.excerpts).toEqual([{ category: 'RunNote', source: 1, origin, text }])
  expect(cut.summary).toContain('Agent request from thread "api" (request "review")')

  expect(modelContext(events, Option.some({ ...cut, firstKept: 3, runId })).held).toMatchObject([
    { message: { _tag: 'RunNote', origin } },
  ])
})

test('allows attributed local recall but not a user evidence match', () => {
  expect(recallEvents(events, { userQuery: 'private' })).toEqual(Result.succeed('{"events":[]}'))

  expect(Result.getOrThrow(recallEvents(events, { sequence: 1 }))).toContain(
    '[1] Agent request from thread "api" (request "review")',
  )
})

test('keeps the user retry available while an agent waits behind a pause', () => {
  const failure = { reason: 'RateLimited', message: 'Paused' } as const

  const paused = sequenced([{ _tag: 'RunPaused', runId, ...failure }, ...events.slice(0, 1)])

  expect(projectStopSequence(paused, { status: 'Failed', failure })).toEqual({ stopSequence: 1 })
})
