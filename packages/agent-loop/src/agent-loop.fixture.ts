import { appendFile, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { BunServices } from '@effect/platform-bun'
import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer, Queue, Schema, Stream } from 'effect'
import type { Scope } from 'effect'

import { AgentLoop } from './agent-loop.ts'
import type { DirectoryInstructions } from './directory-instructions.ts'
import { ModelProvider, ModelSettings, ProviderError } from './model-provider.ts'
import type { ModelCapability, ModelRequest, ProviderEvent } from './model-provider.ts'
import { QuotaLedger } from './quota-ledger.ts'
import type { ModelMessage } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { defineTool, ToolFailure, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'
import type { Tool, ToolLockMode } from './tool-registry.ts'

export const thread = ThreadId.make('thread')

type Script = (request: ModelRequest) => Stream.Stream<ProviderEvent, ProviderError>

export const stubModel: ModelCapability = {
  id: 'stub',
  name: 'Fixture',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard', 'fast'],
  imageInput: false,
  contextWindow: 1024,
}

const otherProviderModel: ModelCapability = {
  id: 'stub-claude',
  name: 'Other fixture',
  provider: 'Claude',
  thinkingLevels: ['low', 'high'],
  speeds: ['standard'],
  imageInput: false,
  contextWindow: 1024,
}

export const scriptedProvider = (
  scripts: ReadonlyArray<Script>,
  models: ReadonlyArray<ModelCapability> = [stubModel],
) => {
  const requests: Array<ModelRequest> = []

  const layer = Layer.succeed(ModelProvider, {
    models,
    stream: (request) => {
      const script = scripts[requests.length]

      requests.push(request)

      return (
        script?.(request) ??
        Stream.fail(
          new ProviderError({
            reason: 'InvalidRequest',
            message: 'The fixture has no script for this request.',
          }),
        )
      )
    },
  })

  const requestAt = (index: number) => {
    const request = requests[index]

    if (request === undefined) {
      throw new Error(`Expected model request ${index + 1}`)
    }

    return request
  }

  return { layer, requests, requestAt }
}

const sameProviderModel: ModelCapability = { ...stubModel, id: 'stub-mini', speeds: ['standard'] }

export const withOtherProvider = [stubModel, otherProviderModel, sameProviderModel]

export const retryReceipts = () => {
  const deadlines = Effect.runSync(Queue.unbounded<number>())

  const store = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (source) =>
      ThreadStore.of({
        ...source,
        append: (...args) =>
          source
            .append(...args)
            .pipe(
              Effect.tap((saved) =>
                saved._tag === 'ResponseRetryScheduled'
                  ? Queue.offer(deadlines, saved.retryAt)
                  : Effect.void,
              ),
            ),
      }),
    ),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  return { store, nextDeadline: Queue.take(deadlines) }
}

type ScenarioStore = string | Layer.Layer<ThreadStore, ThreadStoreError>

export const loopLayer = (
  provider: Layer.Layer<ModelProvider>,
  tools: ReadonlyArray<Tool>,
  store: ScenarioStore = ':memory:',
  directories = ToolWorkingDirectory.layer(process.cwd()),
  spill = ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
  instructions: Layer.Layer<DirectoryInstructions> | Layer.Layer<never> = Layer.empty,
) => {
  const settings = {
    model: 'stub',
    thinking: 'low',
    speed: 'fast',
    systemPrompt: 'Fixture prompt',
  } as const

  return AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge(
      Layer.mergeAll(
        provider,
        ToolRegistry.layer(tools),
        directories,
        spill,
        typeof store === 'string' ? ThreadStore.sqlite(store) : store,
        Layer.succeed(ModelSettings, settings),
        instructions,
      ),
    ),
  )
}

export const loopScenario = <A, E>(
  provider: Layer.Layer<ModelProvider>,
  tools: ReadonlyArray<Tool>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore | Scope.Scope>,
  store?: ScenarioStore,
  directories?: Layer.Layer<ToolWorkingDirectory>,
  spill?: Layer.Layer<ToolOutputSpill>,
  instructions?: Layer.Layer<DirectoryInstructions>,
) =>
  program.pipe(
    Effect.scoped,
    Effect.provide(loopLayer(provider, tools, store, directories, spill, instructions)),
  )

export const runWithLoop = <A, E>(...args: Parameters<typeof loopScenario<A, E>>) =>
  Effect.runPromise(loopScenario(...args).pipe(Effect.timeout('30 seconds')))

export const testTool = (
  name: string,
  options: {
    readonly lockMode: ToolLockMode
    readonly run: () => Effect.Effect<Schema.Json, ToolFailure>
  },
) =>
  defineTool({
    name,
    description: `Run ${name}`,
    outputSchema: Schema.Json,
    inputSchema: Schema.Record(Schema.String, Schema.Json),
    ...options,
  })

export const toolCall = (name: string, id = name, args: Schema.Json = {}): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'ToolCall', name, toolCallId: ToolCallId.make(id), arguments: args },
})

export const exec = (id: string, code: string) => toolCall('exec', id, { code })

export const assistantText = (text: string): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: { _tag: 'AssistantText', text },
})

export const responseEnded = (
  stopReason: 'Stop' | 'ToolUse' | 'Length' = 'Stop',
  unfinished = false,
): ProviderEvent => ({
  _tag: 'ResponseEnded',
  stopReason,
  unfinished,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
})

export const stop = () => Stream.make(responseEnded())

export const writeMarker = (filename: string) =>
  Effect.tryPromise({
    try: () => appendFile(filename, 'x'),
    catch: () => new ToolFailure({ message: 'Could not write the marker' }),
  })

export const signal = (gate: Deferred.Deferred<void>) => Deferred.succeed(gate, undefined)

export const hold = (ready: Deferred.Deferred<void>) =>
  Stream.fromEffect(signal(ready)).pipe(Stream.drain, Stream.concat(Stream.never))

export const handle = (messages: ReadonlyArray<ModelMessage>) => {
  const result = messages.findLast((message) => message._tag === 'ToolResult')
  const content = result?.outcome._tag === 'Completed' ? result.outcome.content : undefined

  if (typeof content !== 'string' || !content.startsWith('Script running with cell ID ')) {
    throw new Error(`Expected a yielded cell, got ${JSON.stringify(result)}.`)
  }

  return content.split('\n')[0]?.slice('Script running with cell ID '.length) ?? ''
}

export const crashCellHost = (database: string, marker: string) => {
  const fixture = fileURLToPath(new URL('./agent-loop-crash.fixture.ts', import.meta.url))

  return Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, '--no-env-file', fixture, database, marker], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'inherit',
      }),
    ),
    (child) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => child.exited)

        return {
          marker: yield* Effect.promise(() => readFile(marker, 'utf8')),
          signal: child.signalCode,
        }
      }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }

        await child.exited
      }),
  )
}
