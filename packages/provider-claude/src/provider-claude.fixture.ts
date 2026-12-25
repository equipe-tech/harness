import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ConfigProvider, Effect, Layer, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import type { ClaudeProcess } from './claude-process.ts'
import { makeClaudeLayers } from './provider-claude.ts'
import type { ClaudeOptions } from './provider-claude.ts'

export const stubCommand = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./claude-stub.fixture.ts', import.meta.url))],
}

export const definition = {
  name: 'sample',
  description: 'Return a sample',
  inputSchema: { type: 'object', properties: { index: { type: 'integer' } } },
}

export const stubLayer = (options: ClaudeOptions = {}, platform = BunServices.layer) =>
  Layer.unwrap(
    Effect.map(makeClaudeLayers({ ...options, ...stubCommand }), (layers) => layers()),
  ).pipe(Layer.provide([platform, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))]))

export const readEvents = (request: ModelRequest) =>
  Effect.gen(function* () {
    const provider = yield* ModelProvider

    return yield* Stream.runCollect(provider.stream(request))
  })

export const user = (text: string): ModelMessage => ({
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text,
})

export const assistant = (
  request: ModelRequest,
  items: ReadonlyArray<ResponseItem>,
): ModelMessage => ({ _tag: 'ModelResponse', responseId: request.responseId, items })

export const toolResponse = (index: number): Extract<ResponseItem, { _tag: 'ToolCall' }> => ({
  _tag: 'ToolCall',
  name: 'sample',
  toolCallId: ToolCallId.make(`toolu_${index}`),
  arguments: { index },
})

export const outcome = (index: number, content: string): ModelMessage => ({
  _tag: 'ToolResult',
  toolCallId: ToolCallId.make(`toolu_${index}`),
  outcome: { _tag: 'Completed', content },
})

export const request = (
  messages: ReadonlyArray<ModelMessage>,
  patch: Partial<ModelRequest> = {},
): ModelRequest => ({
  threadId: ThreadId.make('thread'),
  runId: RunId.make('run'),
  responseId: ResponseId.make(crypto.randomUUID()),
  account: Option.none(),
  systemPrompt: 'Fixture system prompt',
  model: 'stub-model',
  thinking: 'low',
  speed: 'standard',
  tools: [definition],
  messages,
  ...patch,
})

export const withStubLog = async <A>(run: (path: string) => Promise<A>) => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-claude-test-'))

  const path = join(dir, 'cli.jsonl')

  try {
    const output = await run(path)

    return { output, log: await readFile(path, 'utf8') }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export const idleProcess: ClaudeProcess = {
  read: Effect.never,
  write: () => Effect.void,
  isRunning: Effect.succeed(true),
  close: Effect.void,
  retire: Effect.void,
}

type Child = ChildProcessSpawner.ChildProcessHandle

export const streamPlatform = (stdout: (child: Child) => Effect.Effect<Child['stdout']>) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        spawner
          .spawn(command)
          .pipe(
            Effect.flatMap((child) =>
              ChildProcess.isStandardCommand(command) && command.args.includes('stream-json')
                ? Effect.map(stdout(child), (replaced) =>
                    ChildProcessSpawner.makeHandle({ ...child, stdout: replaced }),
                  )
                : Effect.succeed(child),
            ),
          ),
      ),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer))
