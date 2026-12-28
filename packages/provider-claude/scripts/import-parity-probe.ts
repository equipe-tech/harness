import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Option, Stream } from 'effect'

import { loopbackClaude, sharedMessages } from './claude-loopback.ts'
import type { Wire } from './claude-loopback.ts'
import { streamReply } from './stream-reply.ts'

type Step = {
  readonly label: string
  readonly input?: string
  readonly restart?: boolean
  readonly call?: string
}

const model = 'claude-opus-5-6'

const steps: ReadonlyArray<Step> = [
  { label: 'first live prompt', input: 'First question.', call: 'toolu_probe_1' },
  { label: 'live tool result' },
  { label: 'live follow-up', input: 'Second question.' },
  { label: 'first import', input: 'Third question.', restart: true, call: 'toolu_probe_2' },
  { label: 'import with a tool result', restart: true },
  { label: 'live after import', input: 'Fourth question.' },
  { label: 'last import', input: 'Fifth question.', restart: true },
]

const reply = (index: number, call: string | undefined) =>
  streamReply(
    [
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: `Thought ${index}.` },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: `signature-${index}` },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block:
          call === undefined
            ? { type: 'text', text: '' }
            : { type: 'tool_use', id: call, name: 'mcp__custom-tools__lookup', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta:
          call === undefined
            ? { type: 'text_delta', text: `Answer ${index}.` }
            : { type: 'input_json_delta', partial_json: '{"key":"probe"}' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: call === undefined ? 'end_turn' : 'tool_use', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ],
    model,
    `msg_probe_${index}`,
  )

const compare = (step: string, previous: Wire | undefined, current: Wire | undefined) => {
  if (!previous || !current) {
    return { step, repeatsPrefix: false }
  }

  const shared = sharedMessages(previous, current)
  const sameSystemAndTools = previous.fixed === current.fixed

  return sameSystemAndTools && shared === previous.messages.length
    ? { step, repeatsPrefix: true }
    : {
        step,
        repeatsPrefix: false,
        sameSystemAndTools,
        sharedMessages: shared,
        previousMessages: previous.messages.length,
      }
}

const probeResult = (item: ResponseItem): ReadonlyArray<ModelMessage> =>
  item._tag === 'ToolCall'
    ? [
        {
          _tag: 'ToolResult',
          toolCallId: item.toolCallId,
          outcome: { _tag: 'Completed', content: 'probe value' },
        },
      ]
    : []

const makeRequest = (
  index: number,
  account: ModelRequest['account'],
  messages: ReadonlyArray<ModelMessage>,
): ModelRequest => ({
  threadId: ThreadId.make('import-parity-probe'),
  runId: RunId.make('import-parity-probe'),
  responseId: ResponseId.make(`response-${index}`),
  account,
  systemPrompt: 'Answer in one word.',
  model,
  thinking: 'medium',
  speed: 'standard',
  tools: [
    {
      name: 'lookup',
      description: 'Look up a key.',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    },
  ],
  messages,
})

const converse = Effect.fnUntraced(function* (requests: ReadonlyArray<Wire>) {
  const provider = yield* ModelProvider
  const accounts = yield* provider.accounts?.(model) ?? Effect.succeed([])
  const account = Option.fromUndefinedOr(accounts[0]?.id)

  const messages: Array<ModelMessage> = []

  for (const [index, { label, input, restart }] of steps.entries()) {
    if (input !== undefined) {
      messages.push({ _tag: 'UserMessage', attachments: [], mentions: [], text: input })
    }

    const request = makeRequest(index, account, messages.slice())

    if (restart) {
      yield* provider.releaseSession?.(request) ?? Effect.void
    }

    const events = yield* Stream.runCollect(provider.stream(request))

    if (requests.length !== index + 1) {
      return yield* Effect.fail(
        `${label} ended after ${requests.length} model requests instead of ${index + 1}.`,
      )
    }

    const items = events.flatMap((event) => (event._tag === 'ItemClosed' ? [event.item] : []))

    messages.push(
      { _tag: 'ModelResponse', responseId: request.responseId, items },
      ...items.flatMap(probeResult),
    )
  }
})

const program = Effect.gen(function* () {
  const { requests, layer } = yield* loopbackClaude((index) => reply(index, steps[index - 1]?.call))

  yield* converse(requests).pipe(Effect.provide(layer))

  return steps
    .slice(1)
    .map(({ label }, index) => compare(label, requests[index], requests[index + 1]))
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('2 minutes'))

const reports = await Effect.runPromise(program)

for (const report of reports) {
  await Bun.write(Bun.stdout, `${JSON.stringify(report)}\n`)
}

if (reports.some(({ repeatsPrefix }) => !repeatsPrefix)) {
  process.exitCode = 1
}
