import { expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { acceptedRun } from './agent-loop.fixture.ts'
import { completeRun } from './run-completion.ts'

const runId = RunId.make('coordinating')

const ended = (response: string) =>
  ({
    _tag: 'ResponseEnded',
    runId,
    responseId: ResponseId.make(response),
    decision: 'Continue',
    model: 'stub',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 1,
  }) as const

const call = (response: string, name: string, id: string) =>
  ({
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make(response),
    item: { _tag: 'ToolCall', name, toolCallId: ToolCallId.make(id), arguments: {} },
  }) as const

const delegated = (id: string) =>
  ({
    _tag: 'TaskDelegated',
    runId,
    toolCallId: ToolCallId.make(id),
    worker: ThreadId.make(id),
    task: 'Check the files.',
  }) as const

const finished = (id: string) =>
  ({
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: ToolCallId.make(id),
    outcome: { _tag: 'Completed', content: 'Done.' },
  }) as const

const parked: ReadonlyArray<ThreadEventData> = [
  call('delegation', 'delegate', 'files'),
  call('delegation', 'delegate', 'tests'),
  ended('delegation'),
  delegated('files'),
  delegated('tests'),
  {
    _tag: 'TaskAsked',
    runId,
    toolCallId: ToolCallId.make('files'),
    questions: [{ question: 'Which folder?', field: 'ShortText', options: [] }],
  },
  finished('files'),
]

test('a recovered run sends the results of its own tool calls while a sibling worker runs', () => {
  const saved = acceptedRun(
    runId,
    ...parked,
    call('reading', 'read', 'read'),
    ended('reading'),
    finished('read'),
  )

  expect(completeRun(saved, runId, false)).toEqual({ _tag: 'Request', input: [] })
})

test('a recovered run that parked for its worker calls waits for a reply', () => {
  expect(completeRun(acceptedRun(runId, ...parked.slice(0, 5)), runId, false)).toEqual({
    _tag: 'Wait',
  })
})

test('a refused response ends the run even when a worker question is ready', () => {
  const saved = acceptedRun(
    runId,
    ...parked.slice(0, 5),
    { ...ended('refused'), decision: 'Refusal' },
    {
      _tag: 'TaskAsked',
      runId,
      toolCallId: ToolCallId.make('files'),
      questions: [{ question: 'Which folder?', field: 'ShortText', options: [] }],
    },
  )

  expect(completeRun(saved, runId, false)).toEqual({
    _tag: 'End',
    failure: { reason: 'Refusal', message: 'The provider refused the request.' },
  })
})
