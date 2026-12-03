import { beforeAll, describe, expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ProviderError, ProviderEvent } from '@harness/agent-loop/model-provider'
import { Effect, Stream } from 'effect'

import {
  assistant,
  outcome,
  readEvents,
  request,
  stubLayer,
  toolResponse,
  user,
  withStubLog,
} from './provider-claude.fixture.ts'

const usage = { input: 17, output: 9, cacheRead: 5, cacheWrite: 3 }

const text = (value: string): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'AssistantText', text: value },
})

const run = <A, E>(program: Effect.Effect<A, E, ModelProvider>, layer = stubLayer()) =>
  Effect.runPromise(program.pipe(Effect.provide(layer), Effect.timeout('6 seconds')))

let thinking: ReadonlyArray<ProviderEvent>
let late: ReadonlyArray<ProviderEvent>
let parallel: ReadonlyArray<ProviderEvent>
let serial: ReadonlyArray<ProviderEvent>
let ready: ReadonlyArray<ProviderEvent>
let imported: ReadonlyArray<ProviderEvent>
let fallback: ReadonlyArray<ProviderEvent>
let exited: ProviderError
let denied: ProviderError
let allowed: ReadonlyArray<ProviderEvent>
let interrupted: Awaited<ReturnType<typeof interruptScenario>>

const read = (prompt: string) => readEvents(request([user(prompt)]))

const lateScenario = Effect.gen(function* () {
  const first = request([user('tool')])
  const output = yield* readEvents(first)

  const next = request([
    ...first.messages,
    assistant(first, [toolResponse(0)]),
    outcome(0, 'held result'),
  ])

  return [...output, ...(yield* readEvents(next))]
})

const multipleCalls = (prompt: 'parallel' | 'serial') =>
  Effect.gen(function* () {
    const first = request([user(prompt)])
    const output = yield* readEvents(first)

    const next = request([
      ...first.messages,
      assistant(first, [toolResponse(0), toolResponse(1)]),
      outcome(1, 'second'),
      outcome(0, 'first'),
    ])

    return [...output, ...(yield* readEvents(next))]
  })

const readyScenario = Effect.gen(function* () {
  const first = request([user('start')])

  yield* readEvents(first)

  return yield* readEvents(
    request([
      ...first.messages,
      assistant(first, [{ _tag: 'AssistantText', text: 'start' }]),
      user('follow-up'),
    ]),
  )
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

beforeAll(async () => {
  const results = await Promise.all([
    run(read('think')),
    run(lateScenario),
    run(multipleCalls('parallel')),
    run(multipleCalls('serial')),
    run(readyScenario),
    run(importScenario),
    run(importScenario, stubLayer({ env: { STUB_REFUSE_IMPORT: '1' } })),
    run(read('exit').pipe(Effect.flip)),
    run(read('credits').pipe(Effect.flip)),
    run(read('credits'), stubLayer({ allowUsageCredits: true })),
    interruptScenario(),
  ])

  thinking = results[0]

  late = results[1]

  parallel = results[2]

  serial = results[3]

  ready = results[4]

  imported = results[5]

  fallback = results[6]

  exited = results[7]

  denied = results[8]

  allowed = results[9]

  interrupted = results[10]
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
    },
    { _tag: 'TextDelta', text: 'Hello' },
    { _tag: 'TextDelta', text: ' there' },
    text('Hello there'),
    { _tag: 'ResponseEnded', stopReason: 'Stop', unfinished: false, usage },
  ])
})

test('answers a held MCP invocation on the same process in the next request', () => {
  expect(late).toMatchObject([
    { _tag: 'ItemClosed', item: toolResponse(0) },
    { _tag: 'ResponseEnded', stopReason: 'ToolUse', usage },
    { _tag: 'TextDelta', text: '[{"id":"mcp-10","value":"held result","failed":false}]' },
    text('[{"id":"mcp-10","value":"held result","failed":false}]'),
    { _tag: 'ResponseEnded', stopReason: 'Stop', usage },
  ])
})

test('correlates concurrent same-name calls when results arrive in reverse order', () => {
  expect(parallel.filter(({ _tag }) => _tag === 'ItemClosed')).toEqual([
    { _tag: 'ItemClosed', item: toolResponse(0) },
    { _tag: 'ItemClosed', item: toolResponse(1) },
    text(
      '[{"id":"mcp-11","value":"second","failed":false},{"id":"mcp-10","value":"first","failed":false}]',
    ),
  ])
})

test('queues a result until the CLI issues its matching serial tools/call', () => {
  expect(serial.filter(({ _tag }) => _tag === 'ItemClosed')).toEqual([
    { _tag: 'ItemClosed', item: toolResponse(0) },
    { _tag: 'ItemClosed', item: toolResponse(1) },
    text(
      '[{"id":"mcp-10","value":"first","failed":false},{"id":"mcp-11","value":"second","failed":false}]',
    ),
  ])
})

test('adds user input to the same ready process', () => {
  expect(ready).toContainEqual(text('turn 2'))
})

test('retires a mismatched prefix and imports the supplied history as structured messages', () => {
  expect(imported).toContainEqual(
    text(
      '[{"type":"user","content":[{"type":"text","text":"edited"}]},{"type":"assistant","content":[{"type":"thinking","thinking":"old thought","signature":"keep-me"},{"type":"text","text":"old answer"}]}]',
    ),
  )
})

test('relaunches with one labeled message when the CLI refuses structured import', () => {
  expect(fallback).toContainEqual(
    text('USER: edited\n\nASSISTANT:\nREASONING: old thought\nold answer\n\nUSER: import'),
  )
})

test('reports a process that exits without completing the response', () => {
  expect(exited.reason).toBe('ProcessFailed')
})

test('stops a tool handoff when the CLI reports an overage charge unless allowed', () => {
  expect(denied.reason).toBe('UsageCredits')

  expect(allowed.at(-1)).toEqual({
    _tag: 'ResponseEnded',
    stopReason: 'ToolUse',
    unfinished: false,
    usage,
  })
})

describe('interrupt', () => {
  test('sends an interrupt control frame and retires the process', () => {
    expect(interrupted.output.partial).toEqual([{ _tag: 'TextDelta', text: 'partial' }])
    expect(interrupted.log).toContain('{"interrupt":true}')
    expect(interrupted.log.match(/"launch":/g)).toHaveLength(2)
    expect(interrupted.output.next).toContainEqual(text('turn 1'))
  })

  test('passes the launch prompt and tool schemas without subscription overrides', () => {
    expect(interrupted.log).toContain('"model":"stub-model","override":[]')
    expect(interrupted.log).toContain('"prompt":"Fixture system prompt"')

    expect(interrupted.log).toContain(
      '{"tools":[{"name":"sample","description":"Return a sample","inputSchema":{"type":"object","properties":{"index":{"type":"integer"}}}}]}',
    )
  })
})
