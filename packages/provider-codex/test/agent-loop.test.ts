import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { contextMessages, modelContext } from '@harness/agent-loop/thread-projections'
import { ThreadStore, ThreadStoreError } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from 'effect'

import {
  backendLayer,
  execute,
  frame,
  item,
  message,
  request,
  requestJson,
  sse,
  addAccount,
  replaceAccount,
  terminal,
} from '../src/provider-codex.fixture.ts'

const cell = (id: string, input: string) =>
  item({ type: 'custom_tool_call', name: 'exec', call_id: id, input, status: 'completed' })

test('rejects minimal thinking for GPT-6 Luna without sending a request', async () => {
  const input = { ...request, model: 'gpt-6-luna', thinking: 'minimal' } as const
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
  const lookup = 'text(JSON.stringify(await tools.lookup({ color: "teal" })))'
  const requests: Array<unknown> = []
  const accounts: Array<string | null> = []

  const history = await execute(
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>()
      const encoder = new TextEncoder()

      const codex = backendLayer(
        Effect.fnUntraced(function* (input) {
          accounts.push(input.headers.get('chatgpt-account-id'))

          requests.push(yield* requestJson(input))

          if (requests.length !== 1) {
            return sse(message('The value is teal.') + terminal)
          }

          const stream = Stream.make(cell('call_color', lookup)).pipe(
            Stream.concat(Stream.fromEffect(Deferred.await(called).pipe(Effect.as(terminal)))),
            Stream.map((frame) => encoder.encode(frame)),
            Stream.toReadableStream(),
          )

          return sse(stream)
        }),
      )

      const router = modelRouterLayer([codex])

      const tool = ToolRegistry.layer(
        request.tools.map(({ name, description }) =>
          defineTool({
            name,
            description,
            outputSchema: Schema.Json,
            inputSchema: Schema.Struct({ color: Schema.String }),
            lockMode: 'shared',
            run: (args) => Deferred.succeed(called, undefined).pipe(Effect.as({ seen: args })),
          }),
        ),
      )

      const layer = AgentLoop.layer.pipe(
        Layer.provide(QuotaLedger.discard),
        Layer.provideMerge([
          router,
          tool,
          ThreadStore.sqlite(':memory:'),
          ToolWorkingDirectory.layer(process.cwd()),
          ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
          Layer.succeed(ModelSettings, request),
        ]),
      )

      return yield* Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(request.threadId, 'Look up teal.', 'Interrupt')

        yield* loop.run(request.threadId)

        return contextMessages(modelContext(yield* store.read(request.threadId)))
      }).pipe(Effect.provide(layer))
    }),
  )

  expect(accounts).toEqual(['acct-fixture', 'acct-fixture'])
  expect(requests).toHaveLength(2)

  expect(requests[1]).toMatchObject({
    model: 'gpt-6-luna',
    input: [
      { role: 'developer', content: 'Test prompt' },
      { role: 'user', content: 'Look up teal.' },
      { type: 'custom_tool_call', name: 'exec', call_id: 'call_color', input: lookup },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_color',
        output: 'Script completed.\n{"seen":{"color":"teal"}}',
      },
    ],
  })

  expect(history).toMatchObject([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'Look up teal.' },
    {
      _tag: 'ModelResponse',
      items: [
        {
          _tag: 'ToolCall',
          name: 'exec',
          toolCallId: 'call_color',
          arguments: { code: lookup },
        },
      ],
    },
    {
      _tag: 'ToolResult',
      toolCallId: 'call_color',
      outcome: { _tag: 'Completed', content: 'Script completed.\n{"seen":{"color":"teal"}}' },
    },
    { _tag: 'ModelResponse', items: [{ _tag: 'AssistantText', text: 'The value is teal.' }] },
  ])
})

test('advertises a grammar and replays a multiline Codex call with its custom output', async () => {
  const requests: Array<Schema.Json> = []
  const source = '// @exec: {"max_output_tokens":2}\ntext("abc😀hidden")\n'

  const provider = backendLayer((input) =>
    Effect.gen(function* () {
      requests.push(yield* requestJson(input))

      return sse(
        requests.length === 1
          ? item({
              type: 'custom_tool_call',
              name: 'exec',
              call_id: 'call_script',
              input: source,
              status: 'completed',
            }) + terminal
          : message('Done.') + terminal,
      )
    }),
  )

  const layer = AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provide([
      provider,
      ToolRegistry.layer([]),
      ThreadStore.sqlite(':memory:'),
      ToolWorkingDirectory.layer(process.cwd()),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
      Layer.succeed(ModelSettings, request),
    ]),
  )

  await execute(
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(request.threadId, 'Run the script.', 'Interrupt')

      yield* loop.run(request.threadId)
    }).pipe(Effect.provide(layer)),
  )

  expect(requests[0]).toMatchObject({
    tools: [
      {
        type: 'custom',
        name: 'exec',
        format: {
          type: 'grammar',
          syntax: 'lark',
          definition: expect.stringContaining('pragma_source: PRAGMA_LINE NEWLINE SOURCE'),
        },
      },
      {
        type: 'function',
        name: 'wait',
        strict: false,
        parameters: { properties: { max_tokens: expect.any(Object) } },
      },
      { type: 'function', name: 'ask', parameters: { required: ['questions'] } },
    ],
  })

  expect(requests[1]).toMatchObject({
    input: [
      { role: 'developer' },
      { role: 'user' },
      { type: 'custom_tool_call', name: 'exec', call_id: 'call_script', input: source },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_script',
        output: expect.stringMatching(
          /^Script completed\.\nabc…dden\n\[Output truncated\. Full output: .+call_script-.+\.txt\]$/,
        ),
      },
    ],
  })
})

const accountLoop = (
  accounts: Array<string | null>,
  toolRun: () => Effect.Effect<null>,
  store: Layer.Layer<ThreadStore, ThreadStoreError> = ThreadStore.sqlite(':memory:'),
  bodies: Array<string> = [],
) => {
  const codex = backendLayer((input) =>
    Effect.gen(function* () {
      accounts.push(input.headers.get('chatgpt-account-id'))

      bodies.push(yield* Effect.promise(() => input.text()))

      return accounts.length === 1
        ? sse(cell('call_switch', 'await tools.lookup({})') + terminal)
        : sse(message('Done.') + terminal)
    }),
  )

  return AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge([
      modelRouterLayer([codex]),
      ToolRegistry.layer(
        request.tools.map(({ name, description }) =>
          defineTool({
            name,
            description,
            outputSchema: Schema.Json,
            inputSchema: Schema.Struct({}),
            lockMode: 'shared',
            run: toolRun,
          }),
        ),
      ),
      ToolWorkingDirectory.layer(process.cwd()),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
      store,
      Layer.succeed(ModelSettings, request),
    ]),
    Layer.provideMerge(codex),
  )
}

const runEvents = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap((event) =>
    event._tag === 'ProviderAccountBound' ||
    event._tag === 'ProviderAccountChanged' ||
    event._tag === 'RunEnded'
      ? [event._tag]
      : [],
  )

test('stops the next Codex request after the bound ChatGPT account signs out during a tool call', async () => {
  const accounts: Array<string | null> = []
  const bodies: Array<string> = []

  const observed = await execute(
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>()
      const switched = yield* Deferred.make<void>()

      const toolRun = () =>
        Deferred.succeed(called, undefined).pipe(
          Effect.andThen(Deferred.await(switched)),
          Effect.as(null),
        )

      return yield* Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(request.threadId, 'Run the tool.', 'Interrupt')

        const running = yield* loop
          .run(request.threadId)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(called)

        yield* loop.submit(request.threadId, 'Follow-up before the switch.', 'FollowUp')

        yield* loop.submit(request.threadId, 'Interrupt before the switch.', 'Interrupt')

        yield* replaceAccount('acct-other')

        yield* Deferred.succeed(switched, undefined)

        const failure = yield* Fiber.join(running)
        const stopped = yield* store.read(request.threadId)

        yield* loop.run(request.threadId)

        const requestsBeforeNewInput = accounts.length

        yield* loop.submit(request.threadId, 'Continue with this account.', 'Interrupt')

        yield* loop.run(request.threadId)

        return {
          failure,
          stopped,
          requestsBeforeNewInput,
          resumed: yield* store.read(request.threadId),
        }
      }).pipe(
        Effect.provide(accountLoop(accounts, toolRun, ThreadStore.sqlite(':memory:'), bodies)),
      )
    }),
  )

  expect(observed.failure).toMatchObject({ _tag: 'ProviderError', reason: 'AccountChanged' })
  expect(observed.requestsBeforeNewInput).toBe(1)
  expect(accounts).toEqual(['acct-fixture', 'acct-other'])

  expect(runEvents(observed.stopped)).toEqual([
    'ProviderAccountBound',
    'ProviderAccountChanged',
    'RunEnded',
  ])

  expect(
    [
      'Interrupt before the switch.',
      'Follow-up before the switch.',
      'Continue with this account.',
    ].map((text) => bodies[1]?.includes(text)),
  ).toEqual([true, true, true])

  expect(observed.resumed.filter((event) => event._tag === 'ProviderAccountBound')).toMatchObject([
    { account: 'acct-fixture' },
    { account: 'acct-other' },
  ])
})

test('refuses to continue a run after a restart when its ChatGPT account signed out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-account-'))

  const database = join(directory, 'thread.sqlite')
  const beforeRestart: Array<string | null> = []
  const afterRestart: Array<string | null> = []

  try {
    const observed = await execute(
      Effect.gen(function* () {
        const called = yield* Deferred.make<void>()

        yield* Effect.gen(function* () {
          const loop = yield* AgentLoop

          yield* loop.submit(request.threadId, 'Run the tool.', 'Interrupt')

          const running = yield* loop
            .run(request.threadId)
            .pipe(Effect.forkChild({ startImmediately: true }))

          yield* Deferred.await(called)

          yield* Fiber.interrupt(running)
        }).pipe(
          Effect.provide(
            accountLoop(
              beforeRestart,
              () => Deferred.succeed(called, undefined).pipe(Effect.andThen(Effect.never)),
              ThreadStore.sqlite(database),
            ),
          ),
        )

        return yield* Effect.gen(function* () {
          const loop = yield* AgentLoop
          const store = yield* ThreadStore

          yield* replaceAccount('acct-other')

          return {
            failure: yield* Effect.flip(loop.run(request.threadId)),
            events: yield* store.read(request.threadId),
          }
        }).pipe(
          Effect.provide(
            accountLoop(
              afterRestart,
              () => Effect.die('Unexpected tool run.'),
              ThreadStore.sqlite(database),
            ),
          ),
        )
      }),
    )

    expect(observed.failure).toMatchObject({ _tag: 'ProviderError', reason: 'AccountChanged' })
    expect(beforeRestart).toEqual(['acct-fixture'])
    expect(afterRestart).toEqual([])

    expect(runEvents(observed.events)).toEqual([
      'ProviderAccountBound',
      'ProviderAccountChanged',
      'RunEnded',
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const refuseBinding = Layer.effect(
  ThreadStore,
  Effect.gen(function* () {
    const store = yield* ThreadStore

    return ThreadStore.of({
      ...store,
      append: (threadId, event) =>
        event._tag === 'ProviderAccountBound'
          ? Effect.fail(new ThreadStoreError({ operation: 'append', cause: 'Refused binding.' }))
          : store.append(threadId, event),
      appendBatch: (threadId, events) =>
        events.some(({ _tag }) => _tag === 'ProviderAccountBound')
          ? Effect.fail(new ThreadStoreError({ operation: 'append', cause: 'Refused binding.' }))
          : store.appendBatch(threadId, events),
    })
  }),
).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

test('sends no Codex request when the account binding cannot be committed', async () => {
  const accounts: Array<string | null> = []

  const failure = await execute(
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(request.threadId, 'Run the tool.', 'Interrupt')

      return yield* Effect.flip(loop.run(request.threadId))
    }).pipe(
      Effect.provide(
        accountLoop(accounts, () => Effect.die('Unexpected tool run.'), refuseBinding),
      ),
    ),
  )

  expect(failure).toMatchObject({ _tag: 'ThreadStoreError', operation: 'append' })
  expect(accounts).toEqual([])
})

const fallbackLoop = (
  accounts: Array<string | null>,
  respond: (account: string | null) => Response,
  settings: Partial<ModelSettings['Service']> = {},
  limited: ReadonlySet<string> = new Set(),
) => {
  const codex = backendLayer((input) =>
    Effect.sync(() => {
      const account = input.headers.get('chatgpt-account-id')

      accounts.push(account)

      return respond(account)
    }),
  )

  return Layer.effectDiscard(addAccount('acct-other')).pipe(
    Layer.provideMerge(
      AgentLoop.layer.pipe(
        Layer.provide(
          Layer.succeed(QuotaLedger, {
            observe: () => Effect.void,
            limited: () => Effect.succeed(limited),
          }),
        ),
        Layer.provideMerge([
          modelRouterLayer([codex]),
          ToolRegistry.layer([]),
          ToolWorkingDirectory.layer(process.cwd()),
          ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
          ThreadStore.sqlite(':memory:'),
          Layer.succeed(ModelSettings, { ...request, ...settings }),
        ]),
        Layer.provideMerge(codex),
      ),
    ),
  )
}

const usageLimit = () => Response.json({ error: { type: 'usage_limit_reached' } }, { status: 429 })

const runOnce = (layer: ReturnType<typeof fallbackLoop>) =>
  execute(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(request.threadId, 'Answer briefly.', 'Interrupt')

      const result = yield* Effect.result(loop.run(request.threadId))

      return {
        result,
        bindings: (yield* store.read(request.threadId)).flatMap((event) =>
          event._tag === 'ProviderAccountBound'
            ? [{ account: event.account, fallbackFrom: event.fallbackFrom }]
            : [],
        ),
      }
    }).pipe(Effect.provide(layer)),
  )

test('moves a run to the next ChatGPT account when its account reaches the usage limit', async () => {
  const accounts: Array<string | null> = []

  const observed = await runOnce(
    fallbackLoop(accounts, (account) =>
      account === 'acct-fixture' ? usageLimit() : sse(message('Done.') + terminal),
    ),
  )

  expect(observed.result._tag).toBe('Success')
  expect(accounts).toEqual(['acct-fixture', 'acct-other'])

  expect(observed.bindings).toEqual([
    { account: 'acct-fixture', fallbackFrom: undefined },
    { account: 'acct-other', fallbackFrom: 'acct-fixture' },
  ])
})

test('pauses the run with the usage limit after every ChatGPT account reached it', async () => {
  const accounts: Array<string | null> = []

  const observed = await runOnce(fallbackLoop(accounts, usageLimit))

  expect(observed.result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'UsageLimitReached' },
  })

  expect(accounts).toEqual(['acct-fixture', 'acct-other'])
})

const done = () => sse(message('Done.') + terminal)

test('starts a run on the preferred account and skips an account at its quota limit', async () => {
  const preferred: Array<string | null> = []
  const skipped: Array<string | null> = []

  await runOnce(fallbackLoop(preferred, done, { preferredAccount: 'acct-other' }))

  await runOnce(fallbackLoop(skipped, done, {}, new Set(['acct-fixture'])))

  expect(preferred).toEqual(['acct-other'])
  expect(skipped).toEqual(['acct-other'])
})

test('replays a committed tool result to the next account after the usage limit ends a response', async () => {
  const accounts: Array<string | null> = []
  const bodies: Array<string> = []
  let toolRuns = 0

  const codex = backendLayer((input) =>
    Effect.gen(function* () {
      const account = input.headers.get('chatgpt-account-id')

      accounts.push(account)

      bodies.push(yield* Effect.promise(() => input.text()))

      return account === 'acct-fixture'
        ? sse(
            cell('call_limit', 'await tools.lookup({})') +
              frame('response.failed', { response: { error: { code: 'usage_limit_reached' } } }),
          )
        : sse(message('Done.') + terminal)
    }),
  )

  const layer = Layer.effectDiscard(addAccount('acct-other')).pipe(
    Layer.provideMerge(
      AgentLoop.layer.pipe(
        Layer.provide(QuotaLedger.discard),
        Layer.provideMerge([
          modelRouterLayer([codex]),
          ToolRegistry.layer(
            request.tools.map(({ name, description }) =>
              defineTool({
                name,
                description,
                outputSchema: Schema.Json,
                inputSchema: Schema.Struct({}),
                lockMode: 'shared',
                run: () =>
                  Effect.sync(() => {
                    toolRuns += 1

                    return null
                  }),
              }),
            ),
          ),
          ToolWorkingDirectory.layer(process.cwd()),
          ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
          ThreadStore.sqlite(':memory:'),
          Layer.succeed(ModelSettings, request),
        ]),
        Layer.provideMerge(codex),
      ),
    ),
  )

  const result = await execute(
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(request.threadId, 'Run the tool.', 'Interrupt')

      return yield* Effect.result(loop.run(request.threadId))
    }).pipe(Effect.provide(layer)),
  )

  expect(result._tag).toBe('Success')
  expect(accounts).toEqual(['acct-fixture', 'acct-other'])
  expect(toolRuns).toBe(1)
  expect(bodies[1]).toContain('"call_id":"call_limit"')
  expect(bodies[1]).toContain('custom_tool_call_output')
})
