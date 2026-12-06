import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings, ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { modelHistory } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { makeApplyPatch } from '@harness/tools/apply-patch'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { read } from '@harness/tools/read'
import { makeSearchTools } from '@harness/tools/search-tools'
import { Effect, Layer, Stream } from 'effect'
import type { Schema } from 'effect'

const call = (name: string, id: string, args: Schema.Json): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'ToolCall', name, toolCallId: ToolCallId.make(id), arguments: args },
})

const close = (stopReason: 'ToolUse' | 'Stop'): ProviderEvent => ({
  _tag: 'ResponseEnded',
  stopReason,
  unfinished: false,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
})

const replay = (history: Array<ModelRequest>) => {
  const path = 'fixture.txt'
  const readCall = call('read', 'call_read', { path, offset: 2, limit: 1, lineNumbers: true })

  const patchCall = call('apply_patch', 'call_patch', {
    input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch`,
  })

  const afterRead = ({ messages }: ModelRequest) => {
    const readResult = messages.at(-1)

    return readResult?._tag === 'ToolResult' &&
      readResult.outcome._tag === 'Completed' &&
      readResult.outcome.content === '2: old\n\n[More lines exist. Use offset=3 to continue.]'
      ? Stream.make(patchCall, close('ToolUse'))
      : Stream.fail(
          new ProviderError({
            reason: 'InvalidRequest',
            message: 'Expected the selected line before patching.',
          }),
        )
  }

  const replies = [
    () => Stream.make(readCall, close('ToolUse')),
    afterRead,
    () =>
      Stream.make(
        {
          _tag: 'ItemClosed',
          item: { _tag: 'AssistantText', text: 'Updated.' },
        } satisfies ProviderEvent,
        close('Stop'),
      ),
  ]

  return Layer.succeed(ModelProvider, {
    models: [],
    stream: (request) => {
      const reply = replies[history.length]

      history.push(request)

      return (
        reply?.(request) ??
        Stream.fail(
          new ProviderError({
            reason: 'InvalidRequest',
            message: 'Unexpected scripted model request.',
          }),
        )
      )
    },
  })
}

test('reads and patches a thread file and replays both committed tool results', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-file-tools-'))

  const file = join(directory, 'fixture.txt')
  const requests: Array<ModelRequest> = []

  const layer = AgentLoop.layer.pipe(
    Layer.provideMerge([
      Layer.succeed(ModelSettings, {
        model: 'fixture',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Edit the requested file.',
        toolMode: 'direct',
      }),
      ToolWorkingDirectory.layer(directory),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
      Layer.effect(
        ToolRegistry,
        makeApplyPatch.pipe(Effect.map((applyPatch) => ToolRegistry.make([read, applyPatch]))),
      ).pipe(Layer.provide(FileMutationLocks.layer)),
      ThreadStore.sqlite(':memory:'),
      QuotaLedger.discard,
      replay(requests),
    ]),
  )

  try {
    await writeFile(file, 'title\nold\nfooter\n')

    const committed = await Effect.runPromise(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const thread = ThreadId.make('file-tools-thread')

        yield* loop.submit(thread, 'Change old to new in fixture.txt.', 'Interrupt')

        yield* loop.run(thread)

        return modelHistory(yield* store.read(thread))
      }).pipe(Effect.provide(layer)),
    )

    expect(await readFile(file, 'utf8')).toBe('title\nnew\nfooter\n')

    expect(committed.slice(1)).toMatchObject([
      {
        _tag: 'ModelResponse',
        items: [{ _tag: 'ToolCall', name: 'read', toolCallId: 'call_read' }],
      },
      {
        _tag: 'ToolResult',
        toolCallId: 'call_read',
        outcome: {
          _tag: 'Completed',
          content: '2: old\n\n[More lines exist. Use offset=3 to continue.]',
        },
      },
      {
        _tag: 'ModelResponse',
        items: [{ _tag: 'ToolCall', name: 'apply_patch', toolCallId: 'call_patch' }],
      },
      {
        _tag: 'ToolResult',
        toolCallId: 'call_patch',
        outcome: {
          _tag: 'Completed',
          content: 'Success. Updated the following files:\nM fixture.txt\n',
        },
      },
      { _tag: 'ModelResponse', items: [{ _tag: 'AssistantText', text: 'Updated.' }] },
    ])

    expect(requests[2]?.messages).toEqual(committed.slice(0, -1))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const searchReplay = (requests: Array<ModelRequest>) => {
  const steps = [
    [call('files', 'find', { query: 'rouetr.ts' })],
    [
      call('search', 'match', { pattern: '^export const route', path: 'router.ts' }),
      call('search', 'bad-regex', { pattern: '(' }),
    ],
    [call('read', 'inspect', { path: 'router.ts', offset: 2, lineNumbers: true })],
  ]

  return Layer.succeed(ModelProvider, {
    models: [],
    stream: (request) => {
      const calls = steps[requests.length]

      requests.push(request)

      return calls ? Stream.make(...calls, close('ToolUse')) : Stream.make(close('Stop'))
    },
  })
}

test('replays file discovery, content matches, regex errors, and line reads to the model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-search-pipeline-'))

  const requests: Array<ModelRequest> = []

  const layer = AgentLoop.layer.pipe(
    Layer.provideMerge([
      Layer.succeed(ModelSettings, {
        model: 'fixture',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Locate the route definition.',
        toolMode: 'direct',
      }),
      ToolWorkingDirectory.layer(directory),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
      Layer.effect(
        ToolRegistry,
        makeSearchTools.pipe(
          Effect.map((searchTools) => ToolRegistry.make([...searchTools, read])),
        ),
      ).pipe(Layer.provide(BunServices.layer)),
      ThreadStore.sqlite(':memory:'),
      QuotaLedger.discard,
      searchReplay(requests),
    ]),
  )

  try {
    await writeFile(
      join(directory, 'router.ts'),
      'const home = "/"\nexport const route = () => home\n',
    )

    await Effect.runPromise(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const thread = ThreadId.make('search-pipeline-thread')

        yield* loop.submit(thread, 'Find and read the route definition.', 'Interrupt')

        yield* loop.run(thread)
      }).pipe(Effect.provide(layer)),
    )

    expect(requests.at(1)?.messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      toolCallId: 'find',
      outcome: { _tag: 'Completed', content: 'router.ts' },
    })

    expect(requests.at(2)?.messages.slice(-2)).toMatchObject([
      {
        _tag: 'ToolResult',
        toolCallId: 'match',
        outcome: { _tag: 'Completed', content: 'router.ts:2: export const route = () => home' },
      },
      {
        _tag: 'ToolResult',
        toolCallId: 'bad-regex',
        outcome: { _tag: 'Failed', message: expect.stringContaining('unclosed group') },
      },
    ])

    expect(requests.at(3)?.messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      toolCallId: 'inspect',
      outcome: { _tag: 'Completed', content: '2: export const route = () => home\n' },
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
