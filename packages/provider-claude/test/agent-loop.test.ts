import { beforeAll, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import { modelHistory } from '@harness/agent-loop/thread-projections'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Schema } from 'effect'

import { definition, stubLayer, withStubLog } from '../src/provider-claude.fixture.ts'

let history: ReadonlyArray<ModelMessage>
let unknownHistory: ReadonlyArray<ModelMessage>
let coldHistory: ReadonlyArray<ModelMessage>

const loopLayer = (database: string, provider: ReturnType<typeof stubLayer>) =>
  AgentLoop.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ModelSettings, {
          model: 'stub-model',
          thinking: 'off',
          speed: 'standard',
          systemPrompt: 'Fixture',
          toolMode: 'direct',
        }),
        ToolWorkingDirectory.layer(dirname(database)),
        ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
        ToolRegistry.layer([
          defineTool({
            ...definition,
            inputSchema: Schema.Struct({ index: Schema.Int }),
            lockMode: 'shared',
            run: (args) => Effect.succeed({ echoed: args }),
          }),
        ]),
        ThreadStore.sqlite(database),
        provider,
      ),
    ),
  )

const run = <A, E>(
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  layer: ReturnType<typeof loopLayer>,
) => Effect.runPromise(program.pipe(Effect.provide(layer), Effect.timeout('5 seconds')))

const roundTrip = (database: string, provider: ReturnType<typeof stubLayer>) =>
  run(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const thread = ThreadId.make('e2e-claude')

      yield* loop.submit(thread, 'tool', 'Interrupt')

      yield* loop.run(thread)

      const unknown = ThreadId.make('unknown-tool-claude')

      yield* loop.submit(unknown, 'unknown-tool', 'Interrupt')

      yield* loop.run(unknown)

      return [
        modelHistory(yield* store.read(thread)),
        modelHistory(yield* store.read(unknown)),
      ] as const
    }),
    loopLayer(database, provider),
  )

beforeAll(async () => {
  const { output } = await withStubLog(async (path) => {
    const database = join(dirname(path), 'thread.sqlite')
    const env = { STUB_LOG: path }

    const [known, unknown] = await roundTrip(database, stubLayer({ env }))

    const cold = await run(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const thread = ThreadId.make('e2e-claude')

        yield* loop.submit(thread, 'import', 'Interrupt')

        yield* loop.run(thread)

        return modelHistory(yield* store.read(thread))
      }),
      loopLayer(database, stubLayer({ env })),
    )

    return { known, unknown, cold }
  })

  history = output.known

  unknownHistory = output.unknown

  coldHistory = output.cold
}, 12_000)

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

test('imports the committed tool result with its call ID after reopening SQLite', () => {
  expect(coldHistory.at(-1)).toMatchObject({
    _tag: 'ModelResponse',
    items: [
      {
        _tag: 'AssistantText',
        text: JSON.stringify([
          { type: 'user', content: [{ type: 'text', text: 'tool' }] },
          {
            type: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_0',
                name: 'mcp__custom-tools__sample',
                input: { index: 0 },
              },
            ],
          },
          {
            type: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_0', content: '{"echoed":{"index":0}}' },
            ],
          },
          {
            type: 'assistant',
            content: [
              {
                type: 'text',
                text: '[{"id":"mcp-10","value":"{\\"echoed\\":{\\"index\\":0}}","failed":false}]',
              },
            ],
          },
        ]),
      },
    ],
  })
})

test('lets the loop answer an unlisted tool and sends that error to the matching MCP caller', () => {
  expect(unknownHistory.slice(1)).toMatchObject([
    { _tag: 'ModelResponse', items: [{ _tag: 'ToolCall', name: 'unlisted' }] },
    { _tag: 'ToolResult', outcome: { _tag: 'Failed', message: 'Unknown tool: unlisted' } },
    {
      _tag: 'ModelResponse',
      items: [
        {
          _tag: 'AssistantText',
          text: '[{"id":"mcp-10","value":"Unknown tool: unlisted","failed":true}]',
        },
      ],
    },
  ])
})
