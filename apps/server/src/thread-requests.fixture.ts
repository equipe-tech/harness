import { BunServices } from '@effect/platform-bun'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { cancelSavedAgent } from '@harness/agent-loop/run-cancellation'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  responseEnded,
  scriptedProvider,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { readOnlyDelivery } from './agent-delivery.ts'
import type { QuotaSources } from './quota-resume.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { Rooms } from './rooms.ts'
import {
  createThread,
  pollUntil,
  reply,
  resultOf,
  tagged,
  threadProject,
} from './scenario.test-utils.ts'
import { ThreadArchive } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { automaticThreadTitle } from './thread-naming.ts'
import type { NameSuggestion } from './thread-naming.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { makeThreadRequests } from './thread-requests.ts'
import { saveRule } from './thread-rules.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

export type Turn = (request: ModelRequest) => Stream.Stream<ProviderEvent>

export const scripted = (route: (request: ModelRequest) => ReturnType<ReturnType<typeof reply>>) =>
  scriptedProvider(
    Array.from({ length: 16 }, () => route),
    [{ ...stubModel, contextWindow: 200_000 }],
  )

export const conversation = (turns: ReadonlyMap<ThreadId, ReadonlyArray<Turn>>) => {
  const left = new Map(Array.from(turns, ([id, script]) => [id, [...script]]))

  return scriptedProvider(
    Array.from(
      { length: 24 },
      () => (model: ModelRequest) =>
        (left.get(model.threadId)?.shift() ?? reply('Unexpected turn.'))(model),
    ),
    [{ ...stubModel, contextWindow: 200_000 }],
  )
}

export const send =
  (thread: ThreadId, notify = false): Turn =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(
      toolCall('message_thread', 'send', { thread, text: 'Look at this.', notify }),
      responseEnded('ToolUse'),
    )

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.fromJsonString(Schema.Struct({ request: Schema.NonEmptyString })),
  }),
)

export const sentRequest = (request: ModelRequest, call: string) =>
  receipt(resultOf(request, call)?.outcome).content.request

export const cancelSent: Turn = (model) =>
  Stream.make<ReadonlyArray<ProviderEvent>>(
    toolCall('cancel_thread_request', 'cancel', {
      request: sentRequest(model, 'send'),
    }),
    responseEnded('ToolUse'),
  )

export const completed = (request: ModelRequest, call: string) => {
  const outcome = resultOf(request, call)?.outcome

  if (outcome?._tag !== 'Completed') {
    throw new Error(JSON.stringify(outcome))
  }

  return outcome.content
}

export const threadReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ request: InputId, thread: ThreadId, status: Schema.String }),
  ),
)

export const notes = (request: ModelRequest | undefined) =>
  request?.messages.flatMap((message) => (message._tag === 'RunNote' ? [message.text] : [])) ?? []

export const names = ({ tools }: ModelRequest) => tools.map(({ name }) => name)

export const requestServer = Effect.fnUntraced(function* (
  database: string,
  home: string,
  provider: ReturnType<typeof scriptedProvider>,
  worktrees?: (project: string) => string,
  afterCheck: Effect.Effect<void> = Effect.void,
  suggest: NameSuggestion = () => Effect.succeed(null),
  liveRooms?: {
    readonly beforeSignal?: ((id: ThreadId) => Effect.Effect<void>) | undefined
    readonly teamPlanning?: boolean
    readonly quota?: QuotaSources
  },
) {
  const authority = yield* makeThreadAuthority
  const manager = yield* makeThreadRequests(database, authority, undefined, liveRooms?.teamPlanning)
  const catalogContext = yield* Layer.build(threadCatalogLayer(database))
  const catalog = Layer.succeedContext(catalogContext)
  const { organization } = Context.get(catalogContext, ThreadCatalog)
  const nameThread = automaticThreadTitle(organization, suggest, () => Effect.succeed([]))
  const titled = new Set<ThreadId>()

  const execution = threadExecutionLayer(
    database,
    authority,
    () => provider.layer,
    catalog,
    home,
    (handoff) =>
      nameThread(handoff).pipe(Effect.ensuring(Effect.sync(() => titled.add(handoff.threadId)))),
    undefined,
    liveRooms?.quota,
    undefined,
    manager.service,
  ).pipe(Layer.provide(BunServices.layer))

  const creation = threadCreationLayer(() => provider.layer, worktrees, home).pipe(
    Layer.provide([
      catalog,
      BunServices.layer,
      worktreeReclaimLayer(worktrees).pipe(Layer.provide([catalog, BunServices.layer])),
    ]),
  )

  const context = yield* Layer.build(
    Layer.mergeAll(
      creation,
      ThreadArchive.readOnly,
      ThreadOrganization.readOnly,
      catalog,
      ThreadStore.sqlite(database),
    ).pipe(Layer.provideMerge(execution)),
  )

  const service = Context.get(context, ThreadCreation)
  const runtime = Context.get(context, ThreadExecution)

  const { rooms, teamStop } = yield* manager.connect(liveRooms ? undefined : Rooms.readOnly).pipe(
    Effect.provideService(ThreadExecution, {
      ...runtime,
      signalRead: (id) =>
        Effect.andThen(liveRooms?.beforeSignal?.(id) ?? Effect.void, runtime.signalRead(id)),
    }),
    Effect.provideService(ThreadCreation, {
      ...service,
      checkAgent: (...args) => Effect.tap(service.checkAgent(...args), () => afterCheck),
    }),
    Effect.provideContext(context),
  )

  return {
    titled,
    rooms,
    teamStop,
    authority,
    coordination: manager.service,
    execution: runtime,
    creation: service,
    catalog: Context.get(context, ThreadCatalog),
    store: Context.get(context, ThreadStore),
  }
})

export const runsEnded = (
  {
    store,
    execution,
  }: Pick<Effect.Success<ReturnType<typeof requestServer>>, 'store' | 'execution'>,
  id: ThreadId,
  count: number,
) =>
  pollUntil(
    store.read(id),
    (events) => tagged(events, 'RunEnded').length === count && !execution.agentBusy(id),
  )

export const withdrawAgent =
  (store: ThreadStore['Service']): DeliveryServices['cancelAgent'] =>
  (id, inputId, requester) =>
    cancelSavedAgent(id, { inputId, requester }).pipe(
      Effect.provideService(ThreadStore, store),
      Effect.as('withdrawn' as const),
      Effect.orDie,
    )

export const attemptOutcomes = Effect.fnUntraced(function* (
  database: string,
  source: ThreadId,
  project: string,
) {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const submitted: Array<string> = []

  const services: DeliveryServices = {
    ...readOnlyDelivery,
    changes: makeThreadChanges(),
    fetchBase: () => Effect.succeedNone,
    place: () => Effect.die('Unexpected placement'),
    cancelAgent: withdrawAgent(store),
    submitAgent: (_id, inputs) =>
      Effect.sync(() => {
        submitted.push(...inputs.map(({ inputId }) => inputId))
      }),
  }

  const { reconcile } = makeRequestDelivery(store, makeCoordination(database), services)

  for (const event of yield* store.read(source)) {
    if (event._tag === 'ThreadRequested') {
      yield* reconcile(trackRequest(source, project, event, true))
    }
  }

  return submitted
})

export const views = Effect.fnUntraced(function* (database: string, id: ThreadId) {
  const authority = yield* makeThreadAuthority

  return yield* Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const { threads } = yield* reader.readWorkspace()

    return [threads.find((thread) => thread.id === id), yield* reader.GetThread({ id })] as const
  }).pipe(Effect.provide(localWorkspace(database, authority)))
})

export const viewOf = (view: Pick<ThreadSummary, 'status' | 'waitingFor'> | undefined) => ({
  status: view?.status,
  waitingFor: view?.waitingFor,
})

export const setCollaboration = (database: string, value: boolean) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    saveRule(sql, { field: 'coordination', value }),
  ).pipe(Effect.provide(threadDatabaseWriter(database)), Effect.orDie)

export const projectPair = Effect.gen(function* () {
  const { database, cwd, id: source, directory } = yield* threadProject
  const policy = makeCoordination(database)

  const target = yield* createThread(database, cwd)

  const allow = (value: boolean) => setCollaboration(database, value)

  return { database, directory, source, target, project: cwd, policy, allow }
})
