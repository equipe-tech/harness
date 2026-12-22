import { beforeAll, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { MemoryReader } from '@harness/agent-loop/context-memory'
import { ModelSettings } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { contextMessages, modelContext } from '@harness/agent-loop/thread-projections'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Layer, Schema } from 'effect'

import { imageBase64, imageUpload } from '../../agent-loop/src/attachment.fixture.ts'
import { definition, stubLayer, withStubLog } from '../src/provider-claude.fixture.ts'

let execEvents: ReadonlyArray<ThreadEvent>
let history: ReadonlyArray<ModelMessage>
let unknownHistory: ReadonlyArray<ModelMessage>
let coldHistory: ReadonlyArray<ModelMessage>
let waitingLog: string
let resumedLog: string

const loopLayer = (
  database: string,
  provider: ReturnType<typeof stubLayer>,
  model = 'stub-model',
) =>
  AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ModelSettings, {
          model,
          thinking: 'off',
          speed: 'standard',
          systemPrompt: 'Fixture',
        }),
        ToolWorkingDirectory.layer(dirname(database)),
        ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
        ToolRegistry.layer([
          defineTool({
            ...definition,
            outputSchema: Schema.Json,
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

const roundTrip = (database: string, provider: ReturnType<typeof stubLayer>) =>
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const thread = ThreadId.make('e2e-claude')

    yield* loop.submit(thread, 'exec-tool', 'Interrupt')

    yield* loop.run(thread)

    const unknown = ThreadId.make('unknown-tool-claude')

    yield* loop.submit(unknown, 'unknown-tool', 'Interrupt')

    yield* loop.run(unknown)

    return [
      yield* store.read(thread),
      contextMessages(modelContext(yield* store.read(unknown))),
    ] as const
  }).pipe(Effect.provide(loopLayer(database, provider)))

beforeAll(async () => {
  const { output } = await withStubLog((path) => {
    const database = join(dirname(path), 'thread.sqlite')
    const env = { STUB_LOG: path }

    const reopen = Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const thread = ThreadId.make('e2e-claude')

      yield* loop.submit(thread, 'import', 'Interrupt')

      yield* loop.run(thread)

      return contextMessages(modelContext(yield* store.read(thread)))
    }).pipe(Effect.provide(loopLayer(database, stubLayer({ env }))))

    return Effect.runPromise(
      Effect.gen(function* () {
        const [known, unknown] = yield* roundTrip(database, stubLayer({ env }))
        const cold = yield* reopen

        return { known, unknown, cold }
      }).pipe(Effect.timeout('30 seconds')),
    )
  })

  execEvents = output.known

  history = contextMessages(modelContext(output.known))

  unknownHistory = output.unknown

  coldHistory = output.cold
})

beforeAll(async () => {
  const { output, log } = await withStubLog((path) => {
    const database = join(dirname(path), 'ask.sqlite')
    const provider = stubLayer({ env: { STUB_LOG: path } })

    return Effect.runPromise(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const thread = ThreadId.make('ask-claude')

        yield* loop.submit(thread, 'ask-user', 'Interrupt')

        yield* loop.run(thread)

        const waiting = yield* Effect.promise(() => Bun.file(path).text())

        yield* loop.submit(thread, 'blue', 'Interrupt')

        yield* loop.run(thread)

        return waiting
      }).pipe(Effect.provide(loopLayer(database, provider)), Effect.timeout('30 seconds')),
    )
  })

  waitingLog = output

  resumedLog = log
})

test('retires a held Claude MCP request before returning and imports the later answer', () => {
  expect(waitingLog).toContain('"interrupt":true')
  expect(waitingLog).not.toContain('"toolReply"')

  expect(resumedLog).toContain(
    '"importedToolResult":{"type":"tool_result","tool_use_id":"toolu_0","content":[{"type":"text","text":"blue"}]}',
  )

  expect(resumedLog).not.toContain('"toolReply"')
})

test.each([
  ['ask-user', '2.1.265', 'ProviderUnavailable', 'RunPaused'],
  ['ask-late-credits', '2.1.332', 'BillingRestricted', 'RunEnded'],
] as const)('does not park %s on Claude Code %s', async (prompt, version, reason, ended) => {
  const { output } = await withStubLog(async (path) => {
    const database = join(dirname(path), 'rejected-ask.sqlite')
    const versionFile = join(dirname(path), 'version')

    await Bun.write(versionFile, version)

    const provider = stubLayer({ env: { STUB_LOG: path, STUB_VERSION_FILE: versionFile } })

    return Effect.runPromise(
      Effect.gen(function* () {
        const thread = ThreadId.make('rejected-ask')
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, prompt, 'Interrupt')

        const error = yield* loop.run(thread).pipe(Effect.flip)
        const events = yield* store.read(thread)

        return { error, events }
      }).pipe(Effect.provide(loopLayer(database, provider)), Effect.timeout('30 seconds')),
    )
  })

  expect(output.error).toMatchObject({ _tag: 'ProviderError', reason })
  expect(projectPendingQuestion(output.events)).toBeUndefined()
  expect(output.events.at(-1)).toMatchObject({ _tag: ended })

  expect(output.events.find(({ _tag }) => _tag === 'ToolCallFinished')).toMatchObject({
    toolCallId: 'toolu_0',
    outcome: { _tag: 'Failed' },
  })
})

test('a note edited during a tool call does not stop a Claude Code that cannot rebuild the session', async () => {
  let edits = 0

  const memory = Layer.succeed(MemoryReader, () =>
    Effect.sync(() => ({
      history: 'Private' as const,
      entries: [
        {
          id: 'units',
          scope: 'personal' as const,
          kind: 'Preference' as const,
          topic: 'Units',
          text: `Edit ${edits++}`,
          source: null,
          updatedAt: 0,
          available: true,
        },
      ],
    })),
  )

  const { output, log } = await withStubLog(async (path) => {
    const versionFile = join(dirname(path), 'version')

    await Bun.write(versionFile, '2.1.265')

    const provider = stubLayer({ env: { STUB_LOG: path, STUB_VERSION_FILE: versionFile } })

    return Effect.runPromise(
      Effect.gen(function* () {
        const thread = ThreadId.make('old-claude-notes')
        const loop = yield* AgentLoop

        yield* loop.submit(thread, 'exec-tool', 'Interrupt')

        yield* loop.run(thread)

        return yield* (yield* ThreadStore).read(thread)
      }).pipe(
        Effect.provide(
          loopLayer(join(dirname(path), 'notes.sqlite'), provider).pipe(Layer.provide(memory)),
        ),
        Effect.timeout('30 seconds'),
      ),
    )
  })

  expect(output.filter(({ _tag }) => _tag === 'ResponseEnded')).toHaveLength(2)
  expect(output.at(-1)).toMatchObject({ _tag: 'RunEnded' })
  expect(edits).toBeGreaterThan(1)
  expect(log).not.toContain('User-approved notes')
})

const code = 'text(JSON.stringify(await tools.sample({ index: 0 })))'
const cellOutput = 'Script completed.\n{"echoed":{"index":0}}'

test('runs and commits an AgentLoop tool round through the Claude process', () => {
  expect(history).toMatchObject([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'exec-tool' },
    {
      _tag: 'ModelResponse',
      items: [{ _tag: 'ToolCall', name: 'exec', toolCallId: 'toolu_0', arguments: { code } }],
    },
    {
      _tag: 'ToolResult',
      toolCallId: 'toolu_0',
      outcome: { _tag: 'Completed', content: cellOutput },
    },
    {
      _tag: 'ModelResponse',
      items: [
        {
          _tag: 'AssistantText',
          text: JSON.stringify([{ id: 'mcp-10', value: cellOutput, failed: false }]),
        },
      ],
    },
  ])

  const [cellId] = execEvents.flatMap((event) =>
    event._tag === 'CellStarted' && event.toolCallId === 'toolu_0' ? [event.cellId] : [],
  )

  expect(execEvents.filter((event) => 'nested' in event && event.nested)).toMatchObject([
    {
      _tag: 'ToolCallStarted',
      nested: { cellId, line: 1, name: 'sample', arguments: { index: 0 } },
    },
    {
      _tag: 'ToolCallFinished',
      nested: { cellId, line: 1 },
      outcome: { _tag: 'Completed', content: { echoed: { index: 0 } } },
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
          { type: 'user', content: [{ type: 'text', text: 'exec-tool' }] },
          {
            type: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_0',
                name: 'mcp__custom-tools__exec',
                input: { code },
              },
            ],
          },
          {
            type: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_0',
                content: [{ type: 'text', text: cellOutput }],
              },
            ],
          },
          {
            type: 'assistant',
            content: [
              {
                type: 'text',
                text: JSON.stringify([{ id: 'mcp-10', value: cellOutput, failed: false }]),
                cache_control: { type: 'ephemeral', ttl: '1h' },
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

test.each([
  ['truncated', 'Success', { _tag: 'RunEnded' }, true],
  ['always', 'Failure', { _tag: 'RunPaused', reason: 'ImageRejected' }, false],
] as const)(
  'repeats a Claude %s image rejection only once',
  async (rejection, firstOutcome, endEvent, sendsNewImage) => {
    const { output, log } = await withStubLog((path) => {
      const database = join(dirname(path), 'images.sqlite')
      const provider = stubLayer({ env: { STUB_LOG: path, STUB_IMAGE_REJECTION: rejection } })

      return Effect.runPromise(
        Effect.gen(function* () {
          const loop = yield* AgentLoop
          const store = yield* ThreadStore
          const images = yield* AttachmentStore
          const thread = ThreadId.make('claude-image-rejection')

          const broken = yield* images.upload({
            ...imageUpload,
            name: 'broken.png',
            bytes: imageUpload.bytes.subarray(0, 8),
          })

          yield* loop.submit(thread, 'Read the first file.', 'Interrupt', undefined, [broken.id])

          const first = yield* loop.run(thread).pipe(Effect.result)

          if (rejection === 'truncated') {
            yield* loop.submit(thread, 'Continue without the first image.', 'Interrupt')

            yield* loop.run(thread)

            const fixed = yield* images.upload(imageUpload)

            yield* loop.submit(thread, 'Read the second file.', 'Interrupt', undefined, [fixed.id])

            yield* loop.run(thread)
          }

          return { first, events: yield* store.read(thread) }
        }).pipe(
          Effect.provide(
            loopLayer(database, provider, 'claude-haiku-5-5').pipe(
              Layer.provideMerge(
                AttachmentStore.sqlite(database).pipe(Layer.provide(BunServices.layer)),
              ),
            ),
          ),
          Effect.timeout('30 seconds'),
        ),
      )
    })

    const requests = log.split('\n').filter((line) => line.startsWith('{"imageRequest":'))
    const mark = output.events.filter(({ _tag }) => _tag === 'AttachmentsWithheld')

    expect(mark).toMatchObject([{ through: 2 }])
    expect(requests[0]).toContain('iVBORw0KGgo=')
    expect(requests[1]).toContain('broken.png')
    expect(requests.slice(1).join('\n')).not.toContain('iVBORw0KGgo=')
    expect(output.first._tag).toBe(firstOutcome)
    expect(output.events.at(-1)).toMatchObject(endEvent)
    expect(requests.slice(2).join('\n').includes(imageBase64)).toBe(sendsNewImage)
  },
)
