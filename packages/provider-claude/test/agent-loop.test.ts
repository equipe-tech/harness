import { beforeAll, expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import { modelHistory } from '@harness/agent-loop/thread-projections'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { definition, stubLayer } from '../src/provider-claude.fixture.ts'

let history: ReadonlyArray<ModelMessage>

beforeAll(async () => {
  const layer = AgentLoop.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ModelSettings, {
          model: 'stub-model',
          thinking: 'off',
          systemPrompt: 'Fixture',
        }),
        ToolRegistry.layer([
          { ...definition, parallel: true, run: (args) => Effect.succeed({ echoed: args }) },
        ]),
        ThreadStore.sqlite(':memory:'),
        stubLayer(),
      ),
    ),
  )

  history = await Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const thread = ThreadId.make('e2e-claude')

      yield* loop.submit(thread, 'tool', 'Interrupt')

      yield* loop.run(thread)

      return modelHistory(yield* store.read(thread))
    }).pipe(Effect.provide(layer), Effect.timeout('5 seconds')),
  )
})

test('runs and commits an AgentLoop tool round through the Claude process', () => {
  expect(history).toMatchObject([
    { _tag: 'UserMessage', text: 'tool' },
    {
      _tag: 'ModelResponse',
      items: [{ _tag: 'ToolCall', name: 'sample', toolCallId: 'toolu_0', arguments: { index: 0 } }],
    },
    {
      _tag: 'ToolResult',
      toolCallId: 'toolu_0',
      outcome: { _tag: 'Completed', content: { echoed: { index: 0 } } },
    },
    {
      _tag: 'ModelResponse',
      items: [
        {
          _tag: 'AssistantText',
          text: '[{"id":"mcp-10","value":"{\\"echoed\\":{\\"index\\":0}}","failed":false}]',
        },
      ],
    },
  ])
})
