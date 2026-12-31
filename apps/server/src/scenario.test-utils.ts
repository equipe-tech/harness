import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderError, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId } from '@harness/contracts/ids'
import { ThreadId } from '@harness/contracts/ids'
import type { DecisionScope } from '@harness/contracts/project-decisions'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import {
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schedule,
  Stream,
} from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import type { WorkspaceDecisions } from './workspace-decisions.ts'

type ExecutionParts = Parameters<typeof threadExecutionLayer>

export const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

export const runTimed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.timeout('30 seconds'))

export const failure = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? result.failure : undefined

export const observeActivity = (authority: ThreadAuthority, isLive: ThreadAuthority['isLive']) => ({
  isLive,
  running: authority.running,
  get revision() {
    return authority.revision
  },
})

export const createThread = (database: string, cwd: string) =>
  Effect.flatMap(ThreadCatalog, (catalog) =>
    catalog.create({
      cwd,
      systemPrompt: 'Fixture system prompt.',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    }),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

export const threadProjectAt = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const database = join(directory, 'threads.sqlite')
  const cwd = join(directory, 'project')

  yield* fs.makeDirectory(cwd)

  const id = yield* createThread(database, cwd)

  return { fs, directory, database, cwd, id }
})

export const threadProject = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'harness-thread-' }), threadProjectAt),
)

export const serve = (
  database: string,
  provider: ReturnType<typeof scriptedProvider>,
  home?: string,
  {
    catalog,
    loop,
    observe,
  }: {
    readonly catalog?: ExecutionParts[3]
    readonly loop?: ExecutionParts[6]
    readonly observe?: ExecutionParts[10]
  } = {},
) =>
  Effect.gen(function* () {
    const authority = yield* makeThreadAuthority

    const execution = yield* Layer.build(
      threadExecutionLayer(
        database,
        authority,
        () => provider.layer,
        catalog,
        home,
        undefined,
        loop,
        undefined,
        undefined,
        undefined,
        observe,
      ).pipe(Layer.provide(BunServices.layer)),
    )

    return { ...Context.get(execution, ThreadExecution), authority }
  })

export const watchHost = {
  settled: () => undefined,
  changed: () => undefined,
  verify: () => Effect.void,
}

export const reviewProvider = ({ layer }: ReturnType<typeof scriptedProvider>) =>
  Effect.map(ModelProvider, (provider) => ({
    ...provider,
    accounts: () =>
      Effect.succeed([{ provider: 'Claude' as const, id: 'review', label: 'Observer' }]),
  })).pipe(Effect.provide(layer))

export const nextSuggestion = (
  { service }: { readonly service: Pick<WorkspaceDecisions['Service'], 'watch'> },
  scope: DecisionScope,
  previous?: string,
) =>
  service.watch(scope).pipe(
    Stream.filter(({ proposal }) => proposal !== null && proposal.id !== previous),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

type Reply = () => Stream.Stream<ProviderEvent, ProviderError>

const lastText = (request: ModelRequest) =>
  request.messages.findLast((message) => message._tag === 'UserMessage')?.text ?? ''

export const teamProvider = (
  coordinator: ReadonlyArray<(request: ModelRequest) => ReturnType<Reply>>,
  workers: Readonly<Record<string, ReadonlyArray<Reply>>>,
) => {
  const turns: Array<ModelRequest> = []
  const workerTurns = new Map<string, number>()
  const workerThreads = new Map<string, ThreadId>()

  const route = (request: ModelRequest) => {
    if (request.tools.some(({ name }) => name === 'delegate')) {
      const script = coordinator[turns.length]

      turns.push(request)

      return script?.(request) ?? Stream.never
    }

    const task = lastText(request)
    const turn = workerTurns.get(task) ?? 0

    workerThreads.set(task, request.threadId)

    workerTurns.set(task, turn + 1)

    return workers[task]?.[turn]?.() ?? Stream.never
  }

  const worker = (task: string) => workerThreads.get(task) ?? ThreadId.make('unknown')

  return { ...scriptedProvider(Array.from({ length: 24 }, () => route)), turns, worker }
}

export const resultOf = (request: ModelRequest, toolCallId: string) => {
  const found = request.messages.find(
    (message) => message._tag === 'ToolResult' && message.toolCallId === toolCallId,
  )

  return found?._tag === 'ToolResult' ? found : undefined
}

export const pollUntil = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: done }))

export const submitWhenParked = (
  execution: ThreadExecution['Service'],
  request: SubmitThreadInput,
) =>
  execution.submit(request).pipe(
    Effect.retry({
      while: ({ reason }) => reason === 'Busy',
      schedule: Schedule.spaced('20 millis'),
    }),
  )

export const capture = (requested: Deferred.Deferred<ModelRequest>) => (request: ModelRequest) =>
  Stream.fromEffect(Deferred.succeed(requested, request)).pipe(
    Stream.drain,
    Stream.concat(Stream.make(responseEnded())),
  )

export const runShell = (command: string, cwd: string) =>
  Effect.promise(async () => {
    const child = Bun.spawn(['sh', '-c', command], { cwd, stdout: 'pipe', stderr: 'pipe' })

    return { code: await child.exited, stderr: await child.stderr.text() }
  })

export const reply = (text: string) => () =>
  Stream.make<ReadonlyArray<ProviderEvent>>(assistantText(text), responseEnded())

export const appendEvents = (
  database: string,
  id: ThreadId,
  events: ReadonlyArray<ThreadEventData>,
) =>
  Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, events)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

export const tagged = <Tag extends ThreadEvent['_tag']>(
  events: ReadonlyArray<ThreadEvent>,
  tag: Tag,
) => events.filter((event): event is Extract<ThreadEvent, { _tag: Tag }> => event._tag === tag)

export const startedInput = (
  inputId: InputId,
  runId: RunId,
): readonly [ThreadEventData, ThreadEventData] => [
  {
    _tag: 'InputQueued',
    inputId,
    text: 'Start',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId, runId },
]
