import { appendFile, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { BunServices } from '@effect/platform-bun'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Layer, Schema, Stream } from 'effect'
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
import { taskInputId } from './worker-input-id.ts'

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

type LoopParts<PE, PR, TE, TR> = {
  readonly provider: Layer.Layer<ModelProvider, PE, PR>
  readonly settings: ModelSettings['Service']
  readonly registry?: Layer.Layer<ToolRegistry, TE, TR> | undefined
  readonly store?: string | Layer.Layer<ThreadStore, ThreadStoreError> | undefined
  readonly directories?: string | Layer.Layer<ToolWorkingDirectory> | undefined
  readonly spill?: Layer.Layer<ToolOutputSpill> | undefined
  readonly quota?: Layer.Layer<QuotaLedger> | undefined
  readonly instructions?: Layer.Layer<DirectoryInstructions> | Layer.Layer<never> | undefined
}

export const agentLoopLayer = <PE = never, PR = never, TE = never, TR = never>({
  provider,
  settings,
  registry,
  store = ':memory:',
  directories = process.cwd(),
  spill = ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
  quota = QuotaLedger.discard,
  instructions = Layer.empty,
}: LoopParts<PE, PR, TE, TR>) =>
  AgentLoop.layer.pipe(
    Layer.provide(quota),
    Layer.provideMerge(
      Layer.mergeAll(
        provider,
        registry ?? ToolRegistry.layer([]),
        typeof directories === 'string' ? ToolWorkingDirectory.layer(directories) : directories,
        spill,
        Layer.succeed(ModelSettings, settings),
        instructions,
      ),
    ),
    Layer.provideMerge(typeof store === 'string' ? ThreadStore.sqlite(store) : store),
  )

export const loopLayer = (
  provider: Layer.Layer<ModelProvider>,
  tools: ReadonlyArray<Tool>,
  store?: string | Layer.Layer<ThreadStore, ThreadStoreError>,
  directories?: Layer.Layer<ToolWorkingDirectory>,
  spill?: Layer.Layer<ToolOutputSpill>,
  instructions?: Layer.Layer<DirectoryInstructions> | Layer.Layer<never>,
) =>
  agentLoopLayer({
    provider,
    registry: ToolRegistry.layer(tools),
    settings: { model: 'stub', thinking: 'low', speed: 'fast', systemPrompt: 'Fixture prompt' },
    store,
    directories,
    spill,
    instructions,
  })

export const loopScenario = <A, E>(
  provider: Layer.Layer<ModelProvider>,
  tools: ReadonlyArray<Tool>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore | Scope.Scope>,
  filename?: string,
  directories?: Layer.Layer<ToolWorkingDirectory>,
  spill?: Layer.Layer<ToolOutputSpill>,
  instructions?: Layer.Layer<DirectoryInstructions>,
) =>
  program.pipe(
    Effect.scoped,
    Effect.provide(loopLayer(provider, tools, filename, directories, spill, instructions)),
  )

export const runWithLoop = <A, E>(...args: Parameters<typeof loopScenario<A, E>>) =>
  Effect.runPromise(loopScenario(...args).pipe(Effect.timeout('30 seconds')))

export const runAndRead = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore

  yield* loop.run(thread)

  return yield* store.read(thread)
})

export const submitAndRead = (text: string) =>
  Effect.flatMap(AgentLoop, (loop) => loop.submit(thread, text, 'Interrupt')).pipe(
    Effect.andThen(runAndRead),
  )

export const runTask = Effect.fnUntraced(function* (worker: ThreadId, call: string, text: string) {
  const loop = yield* AgentLoop

  yield* loop.submit(worker, text, 'Interrupt', taskInputId(ToolCallId.make(call)))

  yield* loop.run(worker)
})

export const runWithDelegation = <A, E, R>(
  provider: ReturnType<typeof scriptedProvider>,
  delegation: Layer.Layer<R>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  tools: ReadonlyArray<Tool> = [],
  store?: Parameters<typeof loopLayer>[2],
) =>
  program.pipe(
    Effect.provide(loopLayer(provider.layer, tools, store).pipe(Layer.provide(delegation))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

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

export const savedRun = RunId.make('saved-run')

const savedResponse = ResponseId.make('saved-response')

export const parkedRun = (
  waits: Readonly<Record<string, string>>,
  delegated: Readonly<Record<string, string>> = {},
): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make('saved-input')
  const runId = savedRun

  const item = (name: string, id: string, args: Schema.Json): ThreadEventData => ({
    _tag: 'ItemCompleted',
    runId,
    responseId: savedResponse,
    item: { _tag: 'ToolCall', name, toolCallId: ToolCallId.make(id), arguments: args },
  })

  return [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'Check the API.',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId, runId },
    ...Object.entries(delegated).map(([id, task]) => item('delegate', id, { task })),
    ...Object.entries(waits).map(([id, request]) => item('wait_thread', id, { request })),
    {
      _tag: 'ResponseEnded',
      runId,
      responseId: savedResponse,
      decision: 'Continue',
      model: 'stub',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 0,
    },
    ...Object.entries(delegated).map(([id, task]): ThreadEventData => ({
      _tag: 'TaskDelegated',
      runId,
      toolCallId: ToolCallId.make(id),
      worker: ThreadId.make(`${id}-worker`),
      task,
    })),
    ...Object.keys(waits).map((id): ThreadEventData => ({
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: ToolCallId.make(id),
    })),
  ]
}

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

export const answer =
  (...texts: ReadonlyArray<string>) =>
  () =>
    Stream.make(...texts.map(assistantText), responseEnded())

export const calls =
  (...events: ReadonlyArray<() => ProviderEvent>) =>
  () =>
    Stream.make(...events.map((event) => event()), responseEnded('ToolUse'))

export const overflow = () =>
  Stream.fail(new ProviderError({ reason: 'ContextOverflow', message: 'Fixture overflow.' }))

export const stop = () => Stream.make(responseEnded())

export const delegatePair = () =>
  Stream.make(
    toolCall('delegate', 'task-files', { task: 'Count the files.' }),
    toolCall('delegate', 'task-tests', { task: 'Count the tests.' }),
    responseEnded('ToolUse'),
  )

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

export const crashChild = (database: string, marker: string) => {
  const fixture = fileURLToPath(new URL('./agent-loop-crash.fixture.ts', import.meta.url))

  return Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, fixture, database, marker], {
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
