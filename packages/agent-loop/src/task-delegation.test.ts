import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { projectWorkerReply } from './task-delegation.ts'

const worker = ThreadId.make('reviewer')
const inputId = InputId.make('task:review')
const runId = RunId.make('review')
const responseId = ResponseId.make('result')

const response = {
  _tag: 'ResponseEnded',
  runId,
  responseId,
  model: 'stub',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 1,
} as const

const reply = (...events: ReadonlyArray<ThreadEventData>) => {
  const history: ReadonlyArray<ThreadEventData> = [
    { _tag: 'InputAccepted', inputId, runId },
    ...events,
    { _tag: 'RunEnded', runId },
  ]

  return Option.getOrUndefined(
    projectWorkerReply(
      history.map((event, index) => ({ ...event, sequence: index + 1, recordedAt: null })),
      { worker, inputId },
    ),
  )?.outcome
}

const progress = {
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: { _tag: 'AssistantText', text: 'Checking files.' },
} as const

const noMessage = {
  _tag: 'Completed',
  content: 'Worker reviewer finished without a final message.',
} as const

test('does not relay earlier worker progress when the terminal response is empty', () => {
  expect(
    reply(
      progress,
      { ...response, decision: 'Continue' },
      { ...response, responseId: ResponseId.make('empty'), decision: 'End' },
    ),
  ).toEqual(noMessage)
})

test('does not reuse text across response boundaries even when the identifier repeats', () => {
  expect(reply(progress, response, response)).toEqual(noMessage)
  expect(reply(progress, response, progress)).toEqual(noMessage)
})

test('requires a successful outcome when the response records one', () => {
  const completed = { ...response, decision: 'End', outcome: { _tag: 'Completed' } } as const
  const unfinished = { ...response, outcome: { _tag: 'Unfinished' } } as const

  expect(reply(progress, completed)).toEqual({
    _tag: 'Completed',
    content: 'Worker reviewer finished:\n\nChecking files.',
  })

  expect(reply(progress, unfinished)).toEqual(noMessage)
})

test('does not relay text from a tool response or a nonterminal decision', () => {
  expect(
    reply(
      progress,
      {
        ...progress,
        item: {
          _tag: 'ToolCall',
          toolCallId: ToolCallId.make('read'),
          name: 'read',
          arguments: {},
        },
      },
      response,
    ),
  ).toEqual(noMessage)

  expect(reply(progress, { ...response, decision: 'Continue' })).toEqual(noMessage)
  expect(reply(progress, { ...response, decision: 'OutputLimitReached' })).toEqual(noMessage)
})

test('relays only explicit final parts in order and retains unphased legacy answers', () => {
  const first = {
    ...progress,
    item: { ...progress.item, text: 'One.', phase: 'FinalAnswer' },
  } as const

  const second = { ...progress, item: { ...first.item, text: 'Two.' } } as const
  const commentary = { ...progress, item: { ...progress.item, phase: 'Commentary' } } as const
  const partial = { ...progress, item: { ...progress.item, phase: 'PartialAnswer' } } as const

  expect(reply(progress, first, commentary, second, partial, response)).toEqual({
    _tag: 'Completed',
    content: 'Worker reviewer finished:\n\nOne.\n\nTwo.',
  })

  expect(reply(commentary, partial, response)).toEqual(noMessage)

  expect(reply(commentary, progress, partial, response)).toEqual({
    _tag: 'Completed',
    content: 'Worker reviewer finished:\n\nChecking files.',
  })
})
