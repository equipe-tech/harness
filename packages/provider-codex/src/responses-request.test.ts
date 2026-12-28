import { expect, test } from 'bun:test'

import { contextMessages } from '@harness/agent-loop/thread-projections'
import type { ModelContext } from '@harness/agent-loop/thread-projections'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { RecordedAt } from '@harness/contracts/thread-event'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { imageAttachment } from '../../agent-loop/src/attachment.fixture.ts'
import { appendContext } from '../../agent-loop/src/context-prefix.ts'
import { appendHistory, followHistory } from '../../agent-loop/src/history-lineage.ts'
import { withMemoryNotes } from '../../agent-loop/src/message-batches.ts'
import { measuredContext } from '../../agent-loop/src/model-context.ts'
import { projectRequestInput } from '../../agent-loop/src/request-attachments.ts'
import { request } from './provider-codex.fixture.ts'
import { responsesRequest } from './responses-request.ts'

const context = (tail: ModelContext['tail']): ModelContext => ({
  summary: Option.none(),
  held: [],
  tail,
})

const note = (text: string, runId = request.runId) =>
  context([
    {
      _tag: 'Message',
      sequence: 2,
      runId,
      message: { _tag: 'RunNote', text },
    },
  ])

const messagesFor = (earlier: ModelContext, recent = context([])) =>
  contextMessages(appendContext(earlier, recent))

test('the same history replays signatures only to the matching model and keeps the new request settings', () => {
  const earlier = context([
    {
      _tag: 'Response',
      sequence: 1,
      runId: request.runId,
      response: {
        _tag: 'ModelResponse',
        responseId: request.responseId,
        items: [
          {
            _tag: 'Reasoning',
            text: 'Inspect',
            signature: { model: request.model, value: 'signed' },
          },
          {
            _tag: 'ToolCall',
            toolCallId: ToolCallId.make('read'),
            name: 'exec',
            format: 'freeform',
            arguments: { code: 'text("]")' },
          },
        ],
      },
      results: [],
    },
  ])

  const first = responsesRequest({ ...request, messages: messagesFor(earlier) }, () => '')
  const call = { type: 'custom_tool_call', call_id: 'read', name: 'exec', input: 'text("]")' }

  expect(first.body.input).toEqual([
    { role: 'developer', content: 'Test prompt' },
    {
      type: 'reasoning',
      encrypted_content: 'signed',
      summary: [{ type: 'summary_text', text: 'Inspect' }],
    },
    call,
  ])

  const next = responsesRequest(
    {
      ...request,
      messages: messagesFor(earlier, note('Line 1\n"},] 文')),
      systemPrompt: 'New instructions',
      model: 'gpt-6-sol',
      speed: 'fast',
      tools: [],
    },
    () => '',
  )

  expect(next.body).toMatchObject({
    service_tier: 'priority',
    tools: [],
    input: [
      { role: 'developer', content: 'New instructions' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Inspect' }] },
      call,
      { role: 'user', content: 'Line 1\n"},] 文' },
    ],
  })
})

test('unchanged approved notes keep the prepared prefix when only the last message changes', () => {
  const earlier = note('shared')

  const annotated = (tail: string) =>
    responsesRequest(
      {
        ...request,
        messages: withMemoryNotes(
          messagesFor(earlier, note(tail)),
          new Map([[0, 'Prefer metric units']]),
        ),
      },
      () => '',
    ).body.input

  const first = annotated('first')
  const next = annotated('next')

  expect(next).toEqual([
    { role: 'developer', content: 'Test prompt' },
    { role: 'user', content: 'Prefer metric units' },
    { role: 'user', content: 'shared' },
    { role: 'user', content: 'next' },
  ])

  expect(next[1]).toBe(first[1])
  expect(next[2]).toBe(first[2])
})

test('image data comes from the current request even when the same messages are sent again', () => {
  const earlier = context([
    {
      _tag: 'Message',
      sequence: 1,
      runId: request.runId,
      message: { _tag: 'UserMessage', text: '', attachments: [imageAttachment], mentions: [] },
    },
  ])

  const input = { ...request, messages: messagesFor(earlier) }

  const urls = ['YQ==', 'Yg=='].map((data) => responsesRequest(input, () => data).body.input.at(-1))

  expect(urls).toEqual([
    {
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==', detail: 'auto' }],
    },
    {
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,Yg==', detail: 'auto' }],
    },
  ])
})

test('reuses the prepared prefix with group references when the next run starts', () => {
  const earlier = context([
    {
      _tag: 'Message',
      sequence: 1,
      runId: request.runId,
      message: {
        _tag: 'UserMessage',
        text: '@Team',
        mentions: [{ start: 0, end: 5, target: { _tag: 'Group', group: 'team' } }],
        attachments: [],
      },
    },
  ])

  const send = (text: string, runId: RunId) => {
    const projected = projectRequestInput(appendContext(earlier, note(text, runId)), {
      imageInput: false,
    })

    return responsesRequest({ ...request, runId, messages: contextMessages(projected) }, () => '')
      .body
  }

  const first = send('first', request.runId)
  const next = send('next', RunId.make('later'))

  expect(next.prompt_cache_key).toBe(first.prompt_cache_key)

  expect(next.input[1]).toBe(first.input[1])

  expect(next.input[1]).toMatchObject({
    role: 'user',
    content: expect.stringContaining('tools.recall({sessions:{group:"ID"}})'),
  })
})

const turnData = (turn: number): ReadonlyArray<ThreadEventData> => {
  const turnInput = InputId.make(`p-${turn}`)
  const turnRun = RunId.make(`prun-${turn}`)
  const turnResponse = ResponseId.make(`presp-${turn}`)

  return [
    {
      _tag: 'InputQueued',
      inputId: turnInput,
      text: `Prompt ${turn}`,
      delivery: 'FollowUp',
      mentions: [],
      attachments: [],
    },
    { _tag: 'InputAccepted', runId: turnRun, inputId: turnInput },
    {
      _tag: 'ItemCompleted',
      runId: turnRun,
      responseId: turnResponse,
      item: { _tag: 'AssistantText', text: `Answer ${turn}` },
    },
    {
      _tag: 'ResponseEnded',
      runId: turnRun,
      responseId: turnResponse,
      decision: 'End',
      model: request.model,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 80,
    },
    { _tag: 'RunEnded', runId: turnRun },
  ]
}

const buildMeasuredBody = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const projected = projectRequestInput(measuredContext(events), { imageInput: false })

  return responsesRequest({ ...request, runId, messages: contextMessages(projected) }, () => '')
    .body
}

test('preserves prepared earlier input across saved prefix advances', () => {
  let sequence = 0

  const all = Array.from({ length: 20 }, (_, index) => turnData(index + 1))
    .flat()
    .map((event) => ({ ...event, sequence: ++sequence, recordedAt: RecordedAt.make(sequence) }))

  let current: ReadonlyArray<ThreadEvent> = all.slice(0, 5)

  followHistory(undefined, current)

  buildMeasuredBody(current, RunId.make('prun-1'))

  current = appendHistory(current, all.slice(5, 10))

  const second = buildMeasuredBody(current, RunId.make('prun-2'))
  let latest = second

  for (let turn = 3; turn <= 20; turn += 1) {
    current = appendHistory(current, all.slice((turn - 1) * 5, turn * 5))

    latest = buildMeasuredBody(current, RunId.make(`prun-${turn}`))
  }

  const expectedInput = [
    { role: 'developer', content: request.systemPrompt },
    ...Array.from({ length: 20 }, (_, index) => {
      const turn = index + 1

      return [
        { role: 'user', content: `Prompt ${turn}` },
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: `Answer ${turn}` }],
        },
      ]
    }).flat(),
  ]

  expect(latest.input[1]).toBe(second.input[1])
  expect(latest.input).toEqual(expectedInput)
})
