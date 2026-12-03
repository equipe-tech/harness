import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { modelHistory } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { Deferred, Effect, Layer, Stream } from 'effect'

import {
  backendLayer,
  call,
  execute,
  message,
  request,
  requestJson,
  sse,
  terminal,
} from '../src/provider-codex.fixture.ts'

test.each([
  ['minimal thinking for GPT-5.6 Luna', { ...request, model: 'gpt-5.6-luna', thinking: 'minimal' }],
  [
    'ultrafast for GPT-6.2 Astra',
    { ...request, model: 'gpt-6.2-astra', thinking: 'low', speed: 'ultrafast' },
  ],
] as const)('rejects %s without sending a request', async (_selection, input) => {
  const layer = modelRouterLayer([backendLayer(() => Effect.die('Unexpected Codex request.'))])

  const result = await execute(
    Effect.gen(function* () {
      const provider = yield* ModelProvider

      return yield* provider.stream(input).pipe(Stream.runDrain, Effect.result)
    }).pipe(Effect.provide(layer)),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidRequest' },
  })
})

test('runs a tool before the Codex response ends and replays the committed result through the router', async () => {
  const requests: Array<unknown> = []

  const history = await execute(
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>()
      const encoder = new TextEncoder()

      const codex = backendLayer(
        Effect.fnUntraced(function* (input) {
          requests.push(yield* requestJson(input))

          if (requests.length !== 1) {
            return sse(message('The value is teal.') + terminal)
          }

          const stream = Stream.make(call('call_color', '{"color":"teal"}')).pipe(
            Stream.concat(Stream.fromEffect(Deferred.await(called).pipe(Effect.as(terminal)))),
            Stream.map((frame) => encoder.encode(frame)),
            Stream.toReadableStream(),
          )

          return sse(stream)
        }),
      )

      const router = modelRouterLayer([codex])

      const tool = ToolRegistry.layer(
        request.tools.map((definition) => ({
          ...definition,
          parallel: true,
          run: (args) => Deferred.succeed(called, undefined).pipe(Effect.as({ seen: args })),
        })),
      )

      const layer = AgentLoop.layer.pipe(
        Layer.provideMerge([
          router,
          tool,
          ThreadStore.sqlite(':memory:'),
          Layer.succeed(ModelSettings, request),
        ]),
      )

      return yield* Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(request.threadId, 'Look up teal.', 'Interrupt')

        yield* loop.run(request.threadId)

        return modelHistory(yield* store.read(request.threadId))
      }).pipe(Effect.provide(layer))
    }),
  )

  expect(requests).toHaveLength(2)

  expect(requests[1]).toMatchObject({
    model: 'gpt-6-luna',
    input: [
      { role: 'developer', content: 'Test prompt' },
      { role: 'user', content: 'Look up teal.' },
      { type: 'function_call', call_id: 'call_color', arguments: '{"color":"teal"}' },
      { type: 'function_call_output', call_id: 'call_color', output: '{"seen":{"color":"teal"}}' },
    ],
  })

  expect(history).toMatchObject([
    { _tag: 'UserMessage', text: 'Look up teal.' },
    {
      _tag: 'ModelResponse',
      items: [
        {
          _tag: 'ToolCall',
          name: 'lookup',
          toolCallId: 'call_color',
          arguments: { color: 'teal' },
        },
      ],
    },
    {
      _tag: 'ToolResult',
      toolCallId: 'call_color',
      outcome: { _tag: 'Completed', content: { seen: { color: 'teal' } } },
    },
    { _tag: 'ModelResponse', items: [{ _tag: 'AssistantText', text: 'The value is teal.' }] },
  ])
})
