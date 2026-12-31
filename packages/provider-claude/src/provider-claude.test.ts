import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Option, Result, Stream } from 'effect'
import type { Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  imageAttachment,
  imageBase64,
  imageUpload,
} from '../../agent-loop/src/attachment.fixture.ts'
import {
  assistant,
  definition,
  outcome,
  readEvents,
  request,
  streamPlatform,
  stubLayer,
  toolResponse,
  user,
  withStubLog,
} from './provider-claude.fixture.ts'
import { makeClaudeSessionPool } from './provider-claude.ts'

const usage = { input: 17, output: 9, cacheRead: 5, cacheWrite: 3 }

const text = (value: string, itemIndex = 0): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'AssistantText', text: value },
  itemIndex,
})

const run = <A, E>(program: Effect.Effect<A, E, ModelProvider>, layer = stubLayer()) =>
  Effect.runPromise(program.pipe(Effect.provide(layer), Effect.timeout('30 seconds')))

const read = (prompt: string) => readEvents(request([user(prompt)]))

test('reports quota without window status and only shows 100 at exhaustion', async () => {
  const events = await run(
    read('follow-up').pipe(Effect.provide(TestClock.layer())),
    stubLayer({ env: { STUB_QUOTA: 'limits' } }),
  )

  expect(
    events.flatMap((event) => (event._tag === 'QuotaObserved' ? [event.observation] : [])),
  ).toEqual([
    { provider: 'Claude', window: 'five_hour', usedPercent: 1, resetsAt: 3_600_000, observedAt: 0 },
    {
      provider: 'Claude',
      window: 'seven_day',
      usedPercent: 99,
      resetsAt: 7_200_000,
      observedAt: 0,
    },
    {
      provider: 'Claude',
      window: 'seven_day_opus',
      usedPercent: 100,
      resetsAt: 7_200_000,
      observedAt: 0,
    },
  ])
})

const parallelScenario = Effect.gen(function* () {
  const first = request([user('parallel')])
  const output = yield* readEvents(first)

  const next = request([
    ...first.messages,
    assistant(first, [toolResponse(0), toolResponse(1)]),
    outcome(1, 'second'),
    outcome(0, 'first'),
  ])

  return [...output, ...(yield* readEvents(next))]
})

const importScenario = Effect.gen(function* () {
  const first = request([user('original')])

  yield* readEvents(first)

  return yield* readEvents(
    request([
      user('edited'),
      assistant(first, [
        {
          _tag: 'Reasoning',
          text: 'old thought',
          signature: { model: 'stub-model', value: 'keep-me' },
        },
        { _tag: 'AssistantText', text: 'old answer' },
      ]),
      user('import'),
    ]),
  )
})

const toolImportScenario = Effect.gen(function* () {
  const first = request([user('parallel')])

  return yield* readEvents(
    request([
      user('edited'),
      assistant(first, [toolResponse(0), toolResponse(1)]),
      outcome(0, 'held result'),
      {
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('toolu_1'),
        outcome: { _tag: 'Failed', message: 'tool failed' },
      },
      assistant(first, [{ _tag: 'AssistantText', text: 'done' }]),
      user('import'),
    ]),
  )
})

const trailingWhitespaceScenario = Effect.gen(function* () {
  const first = request([user('tool')])

  return yield* readEvents(
    request([
      user('edited'),
      assistant(first, [toolResponse(0), { _tag: 'AssistantText', text: '  ' }]),
      outcome(0, 'import'),
    ]),
  )
})

const shortTtlImport = () =>
  withStubLog((path) =>
    run(
      importScenario,
      stubLayer({
        env: {
          STUB_LOG: path,
          CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
          CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL: '5m',
          FORCE_PROMPT_CACHING_5M: '1',
        },
      }),
    ),
  )

const rebuiltCredits = () =>
  withStubLog((path) =>
    Effect.gen(function* () {
      const options = {
        cwd: dirname(path),
        env: { STUB_LOG: path },
        sessionPool: makeClaudeSessionPool(yield* Effect.scope),
      }

      yield* read('late-credits').pipe(Effect.provide(stubLayer(options)))

      return yield* read('follow-up').pipe(Effect.provide(stubLayer(options)), Effect.result)
    }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise),
  )

const reviewScenarios = () =>
  Promise.all([
    run(read('The phrase is out of extra usage.').pipe(Effect.result)),
    run(read('billing-error').pipe(Effect.result)),
    run(read('result-only').pipe(Effect.result)),
    run(
      readEvents(
        request([user('start')], {
          tools: [
            { ...definition, name: 'a/b' },
            { ...definition, name: 'a_b_c14cddc0' },
          ],
        }),
      ).pipe(Effect.result),
    ),
    run(
      readEvents(
        request(
          [
            user('original'),
            assistant(request([]), [
              {
                _tag: 'Reasoning',
                text: 'old thought',
                signature: { model: 'stub-model', value: 'keep-me' },
              },
              { ...toolResponse(0), arguments: [1, 'keep'] },
            ]),
            outcome(0, 'saved'),
            user('import'),
          ],
          { model: 'stub-alias' },
        ),
      ).pipe(Effect.result),
      stubLayer({ env: { STUB_EXIT_ON_INITIALIZE: '1' } }),
    ),
    run(read('overflow').pipe(Effect.result)),
  ])

const parkedHandoffFrame = (rateLimitInfo: Schema.Json) =>
  withStubLog((path) => {
    const releaseOverage = Deferred.makeUnsafe<void>()
    const overageRead = Deferred.makeUnsafe<void>()

    const line = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: rateLimitInfo,
    })

    const frame = Stream.succeed(`${line}\n`).pipe(
      Stream.concat(Stream.fromEffectDrain(Deferred.succeed(overageRead, undefined))),
    )

    const overage = Stream.fromEffect(Effect.as(Deferred.await(releaseOverage), frame))

    const platform = streamPlatform((child) =>
      Effect.succeed(
        child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.map((entry) => Stream.succeed(`${entry}\n`)),
          Stream.merge(overage, { haltStrategy: 'left' }),
          Stream.flatten,
          Stream.encodeText,
        ),
      ),
    )

    return run(
      Effect.gen(function* () {
        const first = request([user('serial')])

        yield* readEvents(first)

        yield* Deferred.succeed(releaseOverage, undefined)

        yield* Deferred.await(overageRead)

        yield* TestClock.adjust('1 second')

        return yield* readEvents(
          request([
            ...first.messages,
            assistant(first, [toolResponse(0), toolResponse(1)]),
            outcome(0, 'first'),
            outcome(1, 'second'),
          ]),
        ).pipe(Effect.result)
      }).pipe(Effect.provide(TestClock.layer())),
      stubLayer({ env: { STUB_LOG: path } }, platform),
    )
  })

const protocolScenario = () =>
  Promise.all([
    run(read('unknown-control')),
    run(read('future-event')),
    run(read('bad-result').pipe(Effect.flip)),
    run(read('bad-mcp').pipe(Effect.flip)),
    run(read('negative-usage').pipe(Effect.flip)),
  ])

const interruptScenario = () =>
  withStubLog((path) =>
    run(
      Effect.gen(function* () {
        const provider = yield* ModelProvider
        const first = request([user('hang')])
        const partial = yield* provider.stream(first).pipe(Stream.take(1), Stream.runCollect)
        const next = yield* readEvents(request([user('follow-up')]))

        return { partial, next }
      }),
      stubLayer({
        env: {
          STUB_LOG: path,
          ANTHROPIC_API_KEY: 'fixture-key',
          ANTHROPIC_BASE_URL: 'fixture-url',
          CLAUDE_CODE_USE_BEDROCK: '1',
        },
      }),
    ),
  )

describe('responses and tool handoffs', () => {
  let thinking: ReadonlyArray<ProviderEvent>
  let parallel: ReadonlyArray<ProviderEvent>
  let exited: ProviderError
  let unclaimed: ReadonlyArray<ProviderEvent>
  let unmatched: ProviderError

  beforeAll(async () => {
    const results = await Promise.all([
      run(read('think').pipe(Effect.provide(TestClock.layer()))),
      run(parallelScenario),
      run(read('exit').pipe(Effect.flip)),
      run(read('unclaimed-tool')),
      run(read('unmatched-claim').pipe(Effect.flip)),
    ])

    thinking = results[0]

    parallel = results[1]

    exited = results[2]

    unclaimed = results[3]

    unmatched = results[4]
  })

  test('streams deltas and signed reasoning and reports usage once', () => {
    expect(thinking).toEqual([
      {
        _tag: 'ItemClosed',
        item: {
          _tag: 'Reasoning',
          text: 'private thought',
          signature: { model: 'stub-model', value: 'signature-token' },
        },
        itemIndex: 0,
      },
      { _tag: 'TextDelta', text: 'Hello', itemIndex: 1 },
      { _tag: 'TextDelta', text: ' there', itemIndex: 1 },
      text('Hello there', 1),
      { _tag: 'ResponseEnded', stopReason: 'Stop', unfinished: false, usage },
    ])
  })

  test('correlates concurrent same-name calls when results arrive in reverse order', () => {
    expect(parallel.filter(({ _tag }) => _tag === 'ItemClosed')).toEqual([
      { _tag: 'ItemClosed', item: toolResponse(0), itemIndex: 0 },
      { _tag: 'ItemClosed', item: toolResponse(1), itemIndex: 1 },
      text(
        '[{"id":"mcp-11","value":"second","failed":false},{"id":"mcp-10","value":"first","failed":false}]',
      ),
    ])
  })

  test('reports a process that exits without completing the response', () => {
    expect(exited.reason).toBe('TransportFailed')
    expect(exited.message).toContain('exit code 3')
  })

  test('ends when the CLI skips the MCP claim for an unlisted tool', () => {
    expect(unclaimed).toMatchObject([
      { _tag: 'ItemClosed', item: { _tag: 'ToolCall', name: 'unlisted' } },
      { _tag: 'ResponseEnded', stopReason: 'ToolUse' },
    ])
  })

  test('fails an MCP claim that does not match the streamed tool call', () => {
    expect(unmatched.reason).toBe('InvalidResponse')
    expect(unmatched.message).toContain('did not match')
  })
})

describe('history replay', () => {
  let toolImport: ReadonlyArray<ProviderEvent>
  let shortTtl: Awaited<ReturnType<typeof shortTtlImport>>
  let trailingWhitespace: ReadonlyArray<ProviderEvent>
  let fallback: ReadonlyArray<ProviderEvent>

  beforeAll(async () => {
    const results = await Promise.all([
      run(importScenario, stubLayer({ env: { STUB_REFUSE_IMPORT: '1' } })),
      run(toolImportScenario),
      shortTtlImport(),
      run(trailingWhitespaceScenario),
    ])

    fallback = results[0]

    toolImport = results[1]

    shortTtl = results[2]

    trailingWhitespace = results[3]
  })

  test('imports completed tool results as text blocks and marks the end of the history for the prompt cache', () => {
    expect(toolImport).toContainEqual(
      text(
        '[{"type":"user","content":[{"type":"text","text":"edited"}]},{"type":"assistant","content":[{"type":"tool_use","id":"toolu_0","name":"mcp__custom-tools__sample","input":{"index":0}},{"type":"tool_use","id":"toolu_1","name":"mcp__custom-tools__sample","input":{"index":1}}]},{"type":"user","content":[{"type":"tool_result","tool_use_id":"toolu_0","content":[{"type":"text","text":"held result"}]},{"type":"tool_result","tool_use_id":"toolu_1","content":"tool failed","is_error":true}]},{"type":"assistant","content":[{"type":"text","text":"done","cache_control":{"type":"ephemeral","ttl":"1h"}}]}]',
      ),
    )
  })

  test('relaunches with one labeled message when the CLI refuses structured import', () => {
    expect(fallback).toContainEqual(
      text('USER: edited\n\nASSISTANT:\nREASONING: old thought\nold answer\n\nUSER: import'),
    )
  })

  test('marks the held tool call instead of the blank text that follows it', () => {
    expect(trailingWhitespace).toContainEqual(
      text(
        '[{"type":"user","content":[{"type":"text","text":"edited"}]},{"type":"assistant","content":[{"type":"tool_use","id":"toolu_0","name":"mcp__custom-tools__sample","input":{"index":0},"cache_control":{"type":"ephemeral","ttl":"1h"}},{"type":"text","text":"  "}]}]',
      ),
    )
  })

  test("keeps the operator's five-minute cache TTL for the CLI and the import marker", () => {
    expect(shortTtl.log).toContain('"override":[],"cacheTtl":"5m"')

    expect(shortTtl.output).toContainEqual(
      text(
        '[{"type":"user","content":[{"type":"text","text":"edited"}]},{"type":"assistant","content":[{"type":"thinking","thinking":"old thought","signature":"keep-me"},{"type":"text","text":"old answer","cache_control":{"type":"ephemeral","ttl":"5m"}}]}]',
      ),
    )
  })
})

const imageOnlyReply = '1 images, no text'

const imageOnly: ModelMessage = {
  _tag: 'UserMessage',
  text: '',
  attachments: [imageAttachment],
  mentions: [],
}

const withImages = (messages: ReadonlyArray<ModelMessage>) =>
  request(messages, { readAttachment: () => Effect.succeed(imageUpload.bytes) })

test('answers a later serial MCP claim with image content only on its matching result', async () => {
  const { log } = await withStubLog((path) =>
    run(
      Effect.gen(function* () {
        const first = request([user('serial')])

        yield* readEvents(first)

        return yield* readEvents(
          withImages([
            ...first.messages,
            assistant(first, [toolResponse(0), toolResponse(1)]),
            {
              _tag: 'ToolResult',
              toolCallId: ToolCallId.make('toolu_1'),
              outcome: { _tag: 'Completed', content: 'plot' },
              attachments: [imageAttachment],
            },
            outcome(0, 'plain'),
          ]),
        )
      }),
      stubLayer({ env: { STUB_LOG: path } }),
    ),
  )

  expect(log).toContain(
    JSON.stringify({
      toolReply: 'mcp-11',
      content: [
        { type: 'text', text: 'plot' },
        { type: 'image', mimeType: 'image/png', data: imageBase64 },
      ],
    }),
  )

  expect(log.split(imageBase64)).toHaveLength(2)
})

test('holds back the next serial tool result once authorization ends and rebuilds on a new process', async () => {
  const { output, log } = await withStubLog((path) =>
    run(
      Effect.gen(function* () {
        const first = request([user('serial')])

        yield* readEvents(first)

        const authorize = Effect.promise(() => Bun.file(path).text()).pipe(
          Effect.flatMap((saved) =>
            saved.includes('"toolReply":"mcp-10"')
              ? Effect.fail(
                  new ProviderError({ reason: 'ProviderFailed', message: 'Guidance changed' }),
                )
              : Effect.void,
          ),
        )

        const messages = [
          ...first.messages,
          assistant(first, [toolResponse(0), toolResponse(1)]),
          outcome(0, 'first'),
          outcome(1, 'second'),
        ]

        const held = yield* readEvents(request(messages, { authorize })).pipe(Effect.result)

        yield* readEvents(request([...messages, user('follow-up')]))

        return held
      }),
      stubLayer({ env: { STUB_LOG: path } }),
    ),
  )

  expect(output).toMatchObject({ _tag: 'Failure', failure: { message: 'Guidance changed' } })
  expect(log).toContain('"toolReply":"mcp-10"')
  expect(log).not.toContain('"toolReply":"mcp-11"')
  expect(log.match(/"launch":/gu)).toHaveLength(2)
})

const imageOnlyScenarios = Effect.gen(function* () {
  const fresh = withImages([imageOnly])
  const freshEvents = yield* readEvents(fresh)
  const reply = assistant(fresh, [{ _tag: 'AssistantText', text: imageOnlyReply }])

  const warm = yield* readEvents(withImages([imageOnly, reply, imageOnly]))

  const imported = yield* readEvents(
    withImages([user('edited'), reply, imageOnly, reply, user('import')]),
  )

  return { fresh: freshEvents, warm, imported }
})

test('sends an image without text as image blocks alone in a fresh, warm, and imported request', async () => {
  const { fresh, warm, imported } = await run(imageOnlyScenarios)

  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: imageBase64 },
  }

  expect(fresh).toContainEqual(text(imageOnlyReply))
  expect(warm).toContainEqual(text(imageOnlyReply))

  expect(imported).toContainEqual(
    text(
      JSON.stringify([
        { type: 'user', content: [{ type: 'text', text: 'edited' }] },
        { type: 'assistant', content: [{ type: 'text', text: imageOnlyReply }] },
        { type: 'user', content: [image] },
        {
          type: 'assistant',
          content: [
            { type: 'text', text: imageOnlyReply, cache_control: { type: 'ephemeral', ttl: '1h' } },
          ],
        },
      ]),
    ),
  )
})

test.each([
  ['before', 0, 0],
  ['after', 1, 1],
])(
  'writes no message when authorization ends %s Claude Code starts',
  async (_name, permitted, launches) => {
    let launched = 0

    const platform = streamPlatform((child) =>
      Effect.sync(() => {
        launched++

        return child.stdout
      }),
    )

    const { output, log } = await withStubLog(async (path) => {
      await Bun.write(path, '')

      let checks = 0

      const authorize = Effect.suspend(() =>
        checks++ < permitted
          ? Effect.void
          : Effect.fail(new ProviderError({ reason: 'ProviderUnavailable', message: 'Withdrawn' })),
      )

      return run(
        readEvents({ ...withImages([imageOnly]), authorize }).pipe(Effect.result),
        stubLayer({ env: { STUB_LOG: path } }, platform),
      )
    })

    expect(output).toMatchObject({ _tag: 'Failure', failure: { message: 'Withdrawn' } })
    expect(launched).toBe(launches)
    expect(log).not.toContain('"images":')
  },
)

describe('usage credits', () => {
  let denied: ProviderError
  let allowed: ReadonlyArray<ProviderEvent>
  let rebuilt: Awaited<ReturnType<typeof rebuiltCredits>>
  let parkedCharge: Awaited<ReturnType<typeof parkedHandoffFrame>>

  beforeAll(async () => {
    const results = await Promise.all([
      run(read('credits').pipe(Effect.flip)),
      run(
        read('credits').pipe(Effect.provide(TestClock.layer())),
        stubLayer({ allowUsageCredits: true }),
      ),
      parkedHandoffFrame({ isUsingOverage: true }),
      rebuiltCredits(),
    ])

    denied = results[0]

    allowed = results[1]

    parkedCharge = results[2]

    rebuilt = results[3]
  })

  test('stops a tool handoff when the CLI reports an overage charge unless allowed', () => {
    expect(denied.reason).toBe('BillingRestricted')

    expect(allowed.at(-1)).toEqual({
      _tag: 'ResponseEnded',
      stopReason: 'ToolUse',
      unfinished: false,
      usage,
    })
  })

  test('a rebuilt provider rejects a late charge before launching another process', () => {
    expect(rebuilt.log.match(/"launch":/gu)).toHaveLength(1)
    expect(rebuilt.log.match(/"interrupt":true/gu)).toHaveLength(1)

    expect(rebuilt.output).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'BillingRestricted' },
    })
  })

  test('blocks a held tool reply when overage was read before the next request', () => {
    expect(parkedCharge.log).not.toContain('"toolReply":')
    expect(parkedCharge.log.match(/"launch":/g)).toHaveLength(1)

    expect(parkedCharge.output).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'BillingRestricted' },
    })
  })
})

test('rejects a malformed Claude overage flag before replying to parked tools', async () => {
  const { output, log } = await parkedHandoffFrame({ isUsingOverage: 'true' })

  expect(output).toMatchObject({
    _tag: 'Failure',
    failure: { reason: 'InvalidResponse' },
  })

  expect(log).not.toContain('"toolReply":')
})

test('reports when a parked Claude process first received quota', async () => {
  const { output } = await parkedHandoffFrame({
    isUsingOverage: false,
    unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 3600 } },
  })

  expect(Result.getOrThrow(output)).toContainEqual({
    _tag: 'QuotaObserved',
    observation: {
      provider: 'Claude',
      window: 'five_hour',
      usedPercent: 25,
      resetsAt: 3_600_000,
      observedAt: 0,
    },
  })
})

describe('request and response validation', () => {
  let reviewCases: Awaited<ReturnType<typeof reviewScenarios>>

  beforeAll(async () => {
    reviewCases = await reviewScenarios()
  })

  test('treats a billing phrase in a successful answer as text', () => {
    expect(Result.getOrThrow(reviewCases[0])).toContainEqual(
      text('The phrase is out of extra usage.'),
    )
  })

  test('recognizes a structured credits rejection without billing text', () => {
    expect(reviewCases[1]).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'BillingRestricted' },
    })
  })

  test('rejects a success that has result text but no closed text block', () => {
    expect(reviewCases[2]).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'InvalidResponse' },
    })
  })

  test('rejects colliding tool aliases at the request boundary', () => {
    expect(reviewCases[3]).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidRequest' } })
  })

  test('replays array tool arguments as labeled text without resolving the alias', () => {
    expect(Result.getOrThrow(reviewCases[4])).toContainEqual(
      text(
        'USER: original\n\nASSISTANT:\nREASONING: old thought\nTOOL CALL sample (toolu_0): [1,"keep"]\n\nTOOL RESULT (toolu_0, Completed): saved\n\nUSER: import',
      ),
    )
  })

  test('reports a prompt that is too long as a context overflow', () => {
    expect(reviewCases[5]).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'ContextOverflow' },
    })
  })
})

describe('protocol compatibility', () => {
  let protocol: Awaited<ReturnType<typeof protocolScenario>>

  beforeAll(async () => {
    protocol = await protocolScenario()
  })

  test('answers an unknown control request with an error', () => {
    expect(protocol[0]).toContainEqual(text('error'))
  })

  test('ignores unrelated fields on an unknown stream event', () => {
    expect(protocol[1]).toContainEqual(text('forward compatible'))
  })

  test('reports a malformed result without waiting for more input', () => {
    expect(protocol[2].reason).toBe('InvalidResponse')
  })

  test('reports a malformed MCP request without waiting for more input', () => {
    expect(protocol[3].reason).toBe('InvalidResponse')
  })

  test('rejects a negative token count before the response ends', () => {
    expect(protocol[4].reason).toBe('InvalidResponse')
  })
})

describe('interrupt', () => {
  let interrupted: Awaited<ReturnType<typeof interruptScenario>>

  beforeAll(async () => {
    interrupted = await interruptScenario()
  })

  test('passes the launch prompt, tool schemas, and the default cache TTL without overrides', () => {
    expect(interrupted.log).toContain('"model":"stub-model","override":[]')
    expect(interrupted.log).toContain('"prompt":"Fixture system prompt"')
    expect(interrupted.log).toContain('"mcpTimeout":"3600000"')
    expect(interrupted.log).toContain('"cacheTtl":"1h"')

    expect(interrupted.log).toContain(
      '{"tools":[{"name":"sample","description":"Return a sample","inputSchema":{"type":"object","properties":{"index":{"type":"integer"}}}}]}',
    )
  })

  test('sends an interrupt control frame and retires the process', () => {
    expect(interrupted.output.partial).toEqual([
      { _tag: 'TextDelta', text: 'partial', itemIndex: 0 },
    ])

    expect(interrupted.log).toContain('{"interrupt":true}')
    expect(interrupted.log.match(/"launch":/g)).toHaveLength(2)
    expect(interrupted.output.next).toContainEqual(text('turn 1'))
  })
})

describe('history with tool results without structured import', () => {
  const toolHistory = Effect.gen(function* () {
    const first = request([user('tool')])

    yield* readEvents(first)

    return yield* readEvents(
      request([
        user('edited'),
        assistant(first, [toolResponse(0)]),
        outcome(0, 'held result'),
        user('import'),
      ]),
    ).pipe(Effect.flip)
  })

  let refused: ProviderError

  let outdated: ProviderError

  beforeAll(async () => {
    await using directory = await mkdtempDisposable(join(tmpdir(), 'claude-version-'))

    const versionFile = join(directory.path, 'version')

    await Bun.write(versionFile, '2.1.265')

    const results = await Promise.all([
      run(toolHistory, stubLayer({ env: { STUB_REFUSE_IMPORT: '1' } })),
      run(toolHistory, stubLayer({ env: { STUB_VERSION_FILE: versionFile } })),
    ])

    refused = results[0]

    outdated = results[1]
  })

  test('fails instead of replaying tool results as user text when the CLI refuses the import', () => {
    expect(refused).toMatchObject({
      reason: 'ProviderUnavailable',
      message: 'Claude Code refused to import this history with its tool results.',
    })
  })

  test('fails before replaying tool results on a CLI without structured import', () => {
    expect(outdated).toMatchObject({
      reason: 'ProviderUnavailable',
      message:
        'Claude Code 2.1.265 cannot import a history with tool results. Update Claude Code to 2.1.292 or later.',
    })
  })
})

test('lists Claude accounts per configuration directory and launches a bound request in its directory', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'harness-claude-accounts-'))

  const second = join(root.path, '0002-second')

  await Bun.write(join(second, 'stub-email'), 'second@example.com')

  await Bun.write(join(root.path, '0003-duplicate', 'stub-email'), 'FIRST@example.com')

  const observed = await withStubLog((log) =>
    run(
      Effect.gen(function* () {
        const provider = yield* ModelProvider
        const accounts = yield* provider.accounts?.() ?? Effect.succeed([])
        const bound = accounts.find(({ label }) => label === 'second@example.com')

        const events = yield* readEvents(
          request([user('follow-up')], { account: Option.some(bound?.id ?? '') }),
        )

        const missing = yield* readEvents(
          request([user('follow-up')], { account: Option.some('removed-account') }),
        ).pipe(Effect.flip)

        const unbound = yield* readEvents(
          request([user('follow-up')], { threadId: ThreadId.make('unbound-thread') }),
        )

        yield* Effect.promise(() => Bun.write(join(second, 'stub-email'), 'third@example.com'))

        const replaced = yield* readEvents(
          request([user('follow-up')], { account: Option.some(bound?.id ?? '') }),
        ).pipe(Effect.flip)

        return { accounts, bound, events, missing, unbound, replaced }
      }).pipe(Effect.provide(TestClock.layer())),
      stubLayer({
        accountsDirectory: root.path,
        env: { STUB_LOG: log, STUB_QUOTA: 'limits', STUB_DEFAULT_EMAIL: 'first@example.com' },
      }),
    ),
  )

  expect(observed.output.accounts.map(({ label }) => label)).toEqual([
    'first@example.com',
    'second@example.com',
  ])

  expect(observed.log).toContain(`"configDirectory":"${second}"`)

  expect(
    observed.output.events.flatMap((event) =>
      event._tag === 'QuotaObserved' ? [event.observation.account] : [],
    ),
  ).toEqual([observed.output.bound?.id, observed.output.bound?.id, observed.output.bound?.id])

  const defaultAccount = observed.output.accounts[0]?.id

  expect(
    observed.output.unbound.flatMap((event) =>
      event._tag === 'AccountBound'
        ? [event.account]
        : event._tag === 'QuotaObserved'
          ? [event.observation.account]
          : [],
    ),
  ).toEqual([defaultAccount, defaultAccount, defaultAccount, defaultAccount])

  expect(observed.output.unbound[0]?._tag).toBe('AccountBound')
  expect(observed.output.missing).toMatchObject({ reason: 'AccountChanged' })
  expect(observed.output.replaced).toMatchObject({ reason: 'AccountChanged' })
  expect(observed.log.match(/"launch":/g)).toHaveLength(2)
})
