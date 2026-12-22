import { expect, test } from 'bun:test'

import { contextMessages, withMemoryNotes } from '@harness/agent-loop/thread-projections'
import type { ModelContext } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import { Option } from 'effect'

import { imageAttachment } from '../../agent-loop/src/attachment.fixture.ts'
import { appendContext } from '../../agent-loop/src/context-prefix.ts'
import { request } from './provider-codex.fixture.ts'
import { responsesRequest } from './responses-request.ts'

const context = (tail: ModelContext['tail']): ModelContext => ({
  summary: Option.none(),
  held: [],
  tail,
})

const note = (text: string) =>
  context([
    {
      _tag: 'Message',
      sequence: 2,
      runId: request.runId,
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

const requestInput = (prefix: ModelContext, recent: ModelContext) =>
  responsesRequest({ ...request, messages: messagesFor(prefix, recent) }, () => '').body.input

test('a shared history accepts different final messages and an empty response', () => {
  const earlier = note('shared')

  const empty = context([
    {
      _tag: 'Response',
      sequence: 3,
      runId: request.runId,
      response: { _tag: 'ModelResponse', responseId: request.responseId, items: [] },
      results: [],
    },
  ])

  const developer = { role: 'developer', content: 'Test prompt' }
  const shared = { role: 'user', content: 'shared' }

  const first = requestInput(earlier, empty)
  const next = requestInput(earlier, note('next'))

  expect(first).toEqual([developer, shared])

  expect(next).toEqual([developer, shared, { role: 'user', content: 'next' }])

  expect(next[1]).toBe(first[1])

  expect(requestInput(empty, note('only'))).toEqual([developer, { role: 'user', content: 'only' }])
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
