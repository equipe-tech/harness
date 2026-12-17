import { expect, test } from 'bun:test'

import type { ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'

import { imageAttachment } from '../../agent-loop/src/attachment.fixture.ts'
import { labeledHistory, structuredHistory } from './history-import.ts'

const model = 'claude-haiku-4-5-20251001'

const response = (id: string, ...items: ReadonlyArray<ResponseItem>) =>
  ({ _tag: 'ModelResponse', responseId: ResponseId.make(id), items }) as const

const earlierPrompt = {
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text: 'Start at 16.',
} as const

const earlierAnswer = response('earlier', { _tag: 'AssistantText', text: 'Starting at 16.' })

const prompt = {
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text: 'Find the next prime.',
} as const

const keptReasoning = response('cut-thinking', {
  _tag: 'Reasoning',
  text: 'Check divisibility.',
  signature: { model, value: 'kept-signature' },
})

const keptText = response('cut-text', { _tag: 'AssistantText', text: '17 is prime.' })
const retryAnswer = response('retry', { _tag: 'AssistantText', text: 'The answer is 17.' })

const nextPrompt = {
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text: 'And after that?',
} as const

const cache = { type: 'ephemeral', ttl: '1h' } as const

const continuation = {
  _tag: 'User' as const,
  content: [{ type: 'text' as const, text: expect.stringMatching(/\S/) }],
}

test('retries a thinking-only cut with the original prompt and a cached prefix', () => {
  expect(
    structuredHistory(
      [earlierPrompt, earlierAnswer, prompt, keptReasoning],
      model,
      new Map(),
      '1h',
      () => '',
    ),
  ).toEqual({
    held: [
      { _tag: 'User', content: [{ type: 'text', text: 'Start at 16.' }] },
      {
        _tag: 'Assistant',
        content: [{ type: 'text', text: 'Starting at 16.', cache_control: cache }],
      },
    ],
    last: { _tag: 'User', content: [{ type: 'text', text: 'Find the next prime.' }] },
  })
})

test('retries a cut with whitespace and signed thinking using only the original prompt', () => {
  const cut = response('cut-whitespace', ...keptReasoning.items, {
    _tag: 'AssistantText',
    text: '  \n',
  })

  expect(structuredHistory([prompt, cut], model, new Map(), '1h', () => '')).toEqual({
    held: [],
    last: { _tag: 'User', content: [{ type: 'text', text: 'Find the next prime.' }] },
  })
})

test('retries a cut after complete text with a live user continuation', () => {
  expect(structuredHistory([prompt, keptText], model, new Map(), '1h', () => '')).toEqual({
    held: [
      { _tag: 'User', content: [{ type: 'text', text: 'Find the next prime.' }] },
      {
        _tag: 'Assistant',
        content: [{ type: 'text', text: '17 is prime.', cache_control: cache }],
      },
    ],
    last: continuation,
  })
})

test.each([model, 'claude-sonnet-4-6'])(
  'imports the retry answer without a separator after a thinking-only cut on %s',
  (replayModel) => {
    expect(
      structuredHistory(
        [prompt, keptReasoning, retryAnswer, nextPrompt],
        replayModel,
        new Map(),
        '1h',
        () => '',
      ),
    ).toEqual({
      held: [
        { _tag: 'User', content: [{ type: 'text', text: 'Find the next prime.' }] },
        {
          _tag: 'Assistant',
          content: [{ type: 'text', text: 'The answer is 17.', cache_control: cache }],
        },
      ],
      last: { _tag: 'User', content: [{ type: 'text', text: 'And after that?' }] },
    })
  },
)

test('holds the original prompt when new input follows a thinking-only cut', () => {
  expect(
    structuredHistory([prompt, keptReasoning, nextPrompt], model, new Map(), '1h', () => ''),
  ).toEqual({
    held: [
      {
        _tag: 'User',
        content: [{ type: 'text', text: 'Find the next prime.', cache_control: cache }],
      },
    ],
    last: { _tag: 'User', content: [{ type: 'text', text: 'And after that?' }] },
  })
})

test('separates the kept cut text from the retry answer exactly once on reimport', () => {
  expect(
    structuredHistory(
      [prompt, keptText, keptReasoning, retryAnswer, nextPrompt],
      model,
      new Map(),
      '1h',
      () => '',
    ),
  ).toEqual({
    held: [
      { _tag: 'User', content: [{ type: 'text', text: 'Find the next prime.' }] },
      { _tag: 'Assistant', content: [{ type: 'text', text: '17 is prime.' }] },
      continuation,
      {
        _tag: 'Assistant',
        content: [{ type: 'text', text: 'The answer is 17.', cache_control: cache }],
      },
    ],
    last: { _tag: 'User', content: [{ type: 'text', text: 'And after that?' }] },
  })
})

test('imports images inside the tool result and omits them from unstructured replay', () => {
  const toolCallId = ToolCallId.make('picture')
  const call = response('cell', { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: {} })

  const result = {
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Failed', message: 'partial' },
    attachments: [imageAttachment],
  } as const

  const messages = [prompt, call, result]
  const history = structuredHistory(messages, model, new Map(), '1h', () => 'encoded-bytes')

  expect(history?.last.content).toEqual([
    {
      type: 'tool_result',
      tool_use_id: 'picture',
      is_error: true,
      content: [
        { type: 'text', text: 'partial' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'encoded-bytes' },
        },
      ],
    },
  ])

  const fallback = labeledHistory(messages, () => 'encoded-bytes')

  expect(JSON.stringify(fallback)).toContain('calibration.png')
  expect(JSON.stringify(fallback)).not.toContain('encoded-bytes')
})

test('keeps the image next to its user message in labeled history', () => {
  const image = {
    id: AttachmentId.make('0'.repeat(64)),
    sha256: '0'.repeat(64),
    name: 'note.png',
    size: 68,
    mediaType: 'image/png',
  } as const

  expect(
    labeledHistory([earlierPrompt, { ...prompt, attachments: [image] }], () => 'encoded-bytes'),
  ).toEqual([
    { type: 'text', text: 'USER: Start at 16.' },
    { type: 'text', text: 'USER: Find the next prime.' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'encoded-bytes' } },
  ])
})
