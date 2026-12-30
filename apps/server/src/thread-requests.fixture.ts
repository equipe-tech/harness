import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { cancelSavedAgent } from '@harness/agent-loop/run-cancellation'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { scriptedProvider, stubModel } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { readOnlyDelivery } from './agent-delivery.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { Rooms } from './rooms.ts'
import { createThread, threadProject } from './scenario.test-utils.ts'
import type { reply } from './scenario.test-utils.ts'
import { ThreadArchive } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { makeThreadRequests } from './thread-requests.ts'
import { saveRule } from './thread-rules.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

export const scripted = (route: (request: ModelRequest) => ReturnType<ReturnType<typeof reply>>) =>
  scriptedProvider(
    Array.from({ length: 16 }, () => route),
    [{ ...stubModel, contextWindow: 200_000 }],
  )

export const names = ({ tools }: ModelRequest) => tools.map(({ name }) => name)

export const requestServer = Effect.fnUntraced(function* (
  database: string,
  home: string,
  provider: ReturnType<typeof scriptedProvider>,
  worktrees?: (project: string) => string,
  afterCheck: Effect.Effect<void> = Effect.void,
  liveRooms?: { readonly beforeSignal?: ((id: ThreadId) => Effect.Effect<void>) | undefined },
) {
  const authority = yield* makeThreadAuthority
  const manager = yield* makeThreadRequests(database, authority)
  const catalog = threadCatalogLayer(database)

  const execution = threadExecutionLayer(
    database,
    authority,
    () => provider.layer,
    catalog,
    home,
    undefined,
    undefined,
    undefined,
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

  const rooms = yield* manager.connect(liveRooms ? undefined : Rooms.readOnly).pipe(
    Effect.provideService(ThreadExecution, {
      ...runtime,
      signalRead: (id) =>
        Effect.andThen(liveRooms?.beforeSignal?.(id) ?? Effect.void, runtime.signalRead(id)),
    }),
    Effect.provideService(ThreadCreation, {
      ...service,
      checkAgent: (request) => Effect.tap(service.checkAgent(request), () => afterCheck),
    }),
    Effect.provideContext(context),
  )

  return {
    rooms,
    authority,
    coordination: manager.service,
    execution: runtime,
    creation: service,
    catalog: Context.get(context, ThreadCatalog),
    store: Context.get(context, ThreadStore),
  }
})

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
    cancelAgent: (id, inputId, requester) =>
      cancelSavedAgent(id, { inputId, requester }).pipe(
        Effect.provideService(ThreadStore, store),
        Effect.as('withdrawn' as const),
        Effect.orDie,
      ),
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
