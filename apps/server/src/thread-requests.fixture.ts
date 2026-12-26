import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import type { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { createThread, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive } from './thread-archive.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { makeThreadRequests } from './thread-requests.ts'
import { saveRule } from './thread-rules.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

export const requestServer = Effect.fnUntraced(function* (
  database: string,
  home: string,
  provider: ReturnType<typeof scriptedProvider>,
  worktrees?: (project: string) => string,
  afterCheck: Effect.Effect<void> = Effect.void,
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

  yield* manager.connect.pipe(
    Effect.provideService(ThreadCreation, {
      ...service,
      checkAgent: (request) => Effect.tap(service.checkAgent(request), () => afterCheck),
    }),
    Effect.provideContext(context),
  )

  return {
    execution: Context.get(context, ThreadExecution),
    creation: service,
    catalog: Context.get(context, ThreadCatalog),
    store: Context.get(context, ThreadStore),
  }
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
