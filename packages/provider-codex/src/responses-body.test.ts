import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ToolCallId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'

import { imageAttachment } from '../../agent-loop/src/attachment.fixture.ts'
import { seededRandom } from '../../agent-loop/src/generated-history.fixture.ts'
import { backendLayer, execute, request, sse, terminal } from './provider-codex.fixture.ts'
import { responsesBodyEncoder } from './responses-body.ts'
import { responsesRequest } from './responses-request.ts'

const threadIdDigest = '4bcfa6ce841be9c1dde5ed42d1f396663b55ebd1a9a225adb21cabf97f8d34ed'

const wire = (input: string, model = 'gpt-6-luna') =>
  `{"model":"${model}","stream":true,"store":false,"include":["reasoning.encrypted_content"],"prompt_cache_key":"${threadIdDigest}","input":[{"role":"developer","content":"Test prompt"}${input}],"tools":[{"type":"function","name":"lookup","description":"Look up a value.","parameters":{"type":"object"},"strict":false}],"tool_choice":"auto","parallel_tool_calls":true,"text":{"verbosity":"low"},"reasoning":{"effort":"none","summary":"auto"}}`

const question: ModelMessage = {
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text: 'Line 1\n"},] 文 \ud800',
}

const reply: ModelMessage = {
  _tag: 'ModelResponse',
  responseId: request.responseId,
  items: [
    { _tag: 'Reasoning', text: 'Inspect', signature: { model: 'gpt-6-luna', value: 'signed' } },
    {
      _tag: 'ToolCall',
      toolCallId: ToolCallId.make('read'),
      name: 'exec',
      format: 'freeform',
      arguments: { code: 'text("]")' },
    },
  ],
}

const silent: ModelMessage = {
  _tag: 'ModelResponse',
  responseId: request.responseId,
  items: [{ _tag: 'AssistantText', text: '' }],
}

const questionWire = String.raw`,{"role":"user","content":"Line 1\n\"},] 文 \ud800"}`

const callWire = String.raw`,{"type":"custom_tool_call","call_id":"read","name":"exec","input":"text(\"]\")"}`

const signedWire =
  ',{"type":"reasoning","encrypted_content":"signed","summary":[{"type":"summary_text","text":"Inspect"}]}'

const plainWire = ',{"role":"assistant","content":[{"type":"output_text","text":"Inspect"}]}'

const sentBodies = (changes: ReadonlyArray<Partial<ModelRequest>>) => {
  const bodies: Array<string> = []

  const backend = backendLayer((incoming) =>
    Effect.promise(() => incoming.text()).pipe(
      Effect.map((body) => {
        bodies.push(body)

        return sse(terminal)
      }),
    ),
  )

  return execute(
    Effect.gen(function* () {
      const provider = yield* ModelProvider

      for (const change of changes) {
        yield* Stream.runDrain(provider.stream({ ...request, ...change }))
      }

      return bodies
    }).pipe(Effect.provide(backend)),
  )
}

test('requests send exact bytes as history grows, the model changes and history is compacted', async () => {
  const history = [question, silent, reply]
  const fresh: ModelMessage = { _tag: 'RunNote', text: 'fresh' }
  const summary: ModelMessage = { _tag: 'RunNote', text: 'summary' }

  expect(
    await sentBodies([
      { messages: history },
      { messages: [...history, fresh] },
      { messages: [...history, fresh], model: 'gpt-6-sol' },
      { messages: [...history, fresh] },
      { messages: [summary, reply, { ...question, text: 'changed' }] },
      { messages: [silent] },
    ]),
  ).toEqual([
    wire(questionWire + signedWire + callWire),
    wire(`${questionWire}${signedWire}${callWire},{"role":"user","content":"fresh"}`),
    wire(`${questionWire}${plainWire}${callWire},{"role":"user","content":"fresh"}`, 'gpt-6-sol'),
    wire(`${questionWire}${signedWire}${callWire},{"role":"user","content":"fresh"}`),
    wire(
      `,{"role":"user","content":"summary"}${signedWire}${callWire},{"role":"user","content":"changed"}`,
    ),
    wire(''),
  ])
})

const reading = (byte: string): Partial<ModelRequest> => ({
  readAttachment: () => Effect.succeed(new TextEncoder().encode(byte)),
})

const imageWire = (data: string) =>
  `,{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,${data}","detail":"auto"}]}`

test('requests take image data and memory notes only from the current request', async () => {
  const image: ModelMessage = {
    _tag: 'UserMessage',
    text: '',
    attachments: [imageAttachment],
    mentions: [],
  }

  const note: ModelMessage = { _tag: 'RunNote', text: 'Prefer metric units', memory: true }

  expect(
    await sentBodies([
      { messages: [note, image], ...reading('a') },
      { messages: [image], ...reading('b') },
    ]),
  ).toEqual([
    wire(`,{"role":"user","content":"Prefer metric units"}${imageWire('YQ==')}`),
    wire(imageWire('Yg==')),
  ])
})

const generatedRequests = (seed: number) => {
  const random = seededRandom(seed)
  const note: ModelMessage = { _tag: 'RunNote', text: 'Prefer metric units', memory: true }
  let messages: ReadonlyArray<ModelMessage> = []
  let model = 'gpt-6-luna'
  let tools = request.tools
  let serial = 0

  const message = (): ModelMessage => {
    const text = `${(serial += 1)} "quoted" \n 文 ${'word '.repeat(random.below(20))}`

    if (random.chance(0.02)) {
      return { _tag: 'UserMessage', text, attachments: [imageAttachment], mentions: [] }
    }

    return [question, { ...question, text }, { ...reply }, { ...silent }][random.below(4)] ?? silent
  }

  const change = () => {
    const index = random.below(messages.length)

    if (random.chance(0.3)) {
      messages = [{ _tag: 'RunNote', text: `summary ${serial}` }, ...messages.slice(index)]
    } else if (random.chance(0.4)) {
      messages = messages.with(index, message())
    } else if (random.chance(0.35)) {
      messages = messages.slice(0, index)
    } else if (random.chance(0.5)) {
      model = random.chance(0.5) ? 'gpt-6-luna' : 'gpt-6-sol'
    } else {
      tools = random.chance(0.5)
        ? []
        : [{ name: 'lookup', description: `${serial}`, inputSchema: {} }]
    }
  }

  return Array.from({ length: 120 }, (): ModelRequest => {
    messages = [...messages, ...Array.from({ length: random.below(5) }, message)]

    if (random.chance(0.12)) {
      change()
    }

    return {
      ...request,
      model,
      tools,
      messages: random.chance(0.2) ? [note, ...messages] : messages,
    }
  })
}

test.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
  'request sequence %i has the bytes of a whole serialization',
  (seed) => {
    const encode = Effect.runSync(responsesBodyEncoder)
    const requests = generatedRequests(seed)

    const bodies = requests.map((sent, index) => encode(sent, () => `image-${index}`, 'acct').json)

    const whole = requests.map((sent, index) =>
      JSON.stringify(responsesRequest(sent, () => `image-${index}`).body),
    )

    expect(bodies).toEqual(whole)
  },
)
