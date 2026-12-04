import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings, modelRouterLayer } from '@harness/agent-loop/model-provider'
import type { ModelUsage } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { claudeLayer } from '@harness/provider-claude/provider-claude'
import { CredentialLock } from '@harness/provider-codex/credential-lock'
import { codexLayerBun } from '@harness/provider-codex/provider-codex'
import { CommandSessions } from '@harness/tools/command-sessions'
import { FileMutationLocks } from '@harness/tools/file-mutation-locks'
import { workToolsLayer } from '@harness/tools/work-tools'
import {
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import type { Option, Scope } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

const ThreadLocation = Schema.Struct({ cwd: Schema.NonEmptyString, systemPrompt: Schema.String })

type ThreadLocation = typeof ThreadLocation.Type

class ThreadCatalogError extends Data.TaggedError('ThreadCatalogError')<{
  readonly operation: 'open' | 'create' | 'find'
  readonly cause: unknown
}> {}

export class ThreadCatalog extends Context.Service<
  ThreadCatalog,
  {
    readonly create: (thread: ThreadLocation) => Effect.Effect<ThreadId, ThreadCatalogError>
    readonly find: (
      id: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadLocation>, ThreadCatalogError>
  }
>()('@harness/cli/ThreadCatalog') {}

const makeThreadCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY NOT NULL,
      cwd TEXT NOT NULL,
      system_prompt TEXT NOT NULL
    ) WITHOUT ROWID
  `

  const insert = SqlSchema.void({
    Request: Schema.Struct({ id: ThreadId, ...ThreadLocation.fields }),
    execute: ({ id, cwd, systemPrompt }) => sql`
      INSERT INTO threads (id, cwd, system_prompt) VALUES (${id}, ${cwd}, ${systemPrompt})
    `,
  })

  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: ThreadLocation,
    execute: (id) => sql`SELECT cwd, system_prompt AS systemPrompt FROM threads WHERE id = ${id}`,
  })

  return ThreadCatalog.of({
    create: ({ cwd, systemPrompt }) => {
      const id = ThreadId.make(crypto.randomUUID())

      return insert({ id, cwd, systemPrompt }).pipe(
        Effect.as(id),
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
      )
    },
    find: (id) =>
      find(id).pipe(
        Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
      ),
  })
})

export const threadCatalogLayer = (filename: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* fs.makeDirectory(dirname(filename), { recursive: true, mode: 0o700 })

      return Layer.effect(ThreadCatalog, makeThreadCatalog).pipe(
        Layer.provide(SqliteClient.layer({ filename })),
      )
    }),
  ).pipe(
    Layer.provide(BunServices.layer),
    Layer.catch((error) =>
      Layer.effect(ThreadCatalog, new ThreadCatalogError({ operation: 'open', cause: error })),
    ),
  )

class ThreadLockError extends Data.TaggedError('ThreadLockError')<{
  readonly threadId: ThreadId
  readonly reason: 'Busy' | 'Unavailable'
}> {
  override get message() {
    return this.reason === 'Busy'
      ? `Thread ${this.threadId} is already open in another harness process.`
      : `Could not lock thread ${this.threadId}.`
  }
}

export const withThreadLock = <A, E, R>(
  filename: string,
  threadId: ThreadId,
  run: Effect.Effect<A, E, R>,
) => {
  const key = createHash('sha256').update(threadId).digest('hex')
  const lock = CredentialLock.layerFile(join(dirname(filename), 'thread-locks', `${key}.lock`), 0)

  return Effect.gen(function* () {
    const credentialLock = yield* CredentialLock

    const result = yield* credentialLock.exclusive(Effect.result(run)).pipe(
      Effect.mapError(
        ({ reason }) =>
          new ThreadLockError({
            threadId,
            reason: reason === 'LockTimeout' ? 'Busy' : 'Unavailable',
          }),
      ),
    )

    return yield* Effect.fromResult(result)
  }).pipe(Effect.provide(lock))
}

export type AppendedEvent = { readonly threadId: ThreadId; readonly event: ThreadEvent }

type RunUsage = ModelUsage & { readonly requests: number }

export class RunObservation extends Context.Service<
  RunObservation,
  {
    readonly subscribe: Effect.Effect<PubSub.Subscription<AppendedEvent>, never, Scope.Scope>
    readonly usage: Effect.Effect<RunUsage>
  }
>()('@harness/cli/RunObservation') {}

const observeRun = Layer.effectContext(
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const provider = yield* ModelProvider
    const events = yield* Effect.acquireRelease(PubSub.unbounded<AppendedEvent>(), PubSub.shutdown)
    const appends = yield* Semaphore.make(1)

    const usage = yield* Ref.make<RunUsage>({
      requests: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })

    return Context.make(RunObservation, {
      subscribe: PubSub.subscribe(events),
      usage: Ref.get(usage),
    }).pipe(
      Context.add(ThreadStore, {
        read: store.read,
        append: (threadId, data) =>
          appends.withPermit(
            store.append(threadId, data).pipe(
              Effect.tap((event) => PubSub.publish(events, { threadId, event })),
              Effect.uninterruptible,
            ),
          ),
      }),
      Context.add(ModelProvider, {
        models: provider.models,
        stream: (request) =>
          Stream.unwrap(
            Ref.update(usage, (total) => ({ ...total, requests: total.requests + 1 })).pipe(
              Effect.as(
                provider.stream(request).pipe(
                  Stream.tap((event) =>
                    event._tag === 'ResponseEnded'
                      ? Ref.update(usage, (total) => ({
                          requests: total.requests,
                          input: total.input + event.usage.input,
                          output: total.output + event.usage.output,
                          cacheRead: total.cacheRead + event.usage.cacheRead,
                          cacheWrite: total.cacheWrite + event.usage.cacheWrite,
                        }))
                      : Effect.void,
                  ),
                ),
              ),
            ),
          ),
      }),
    )
  }),
)

const workTools = workToolsLayer.pipe(
  Layer.provide([FileMutationLocks.layer, CommandSessions.layer]),
  Layer.provide(BunServices.layer),
)

const liveProviders = (cwd: string) =>
  modelRouterLayer([codexLayerBun, claudeLayer({ cwd }).pipe(Layer.provide(BunServices.layer))])

export const harnessRuntimeLayer = (
  filename: string,
  cwd: string,
  configuration: typeof ModelSettings.Service,
  provider = liveProviders(cwd),
) =>
  AgentLoop.layer.pipe(
    Layer.provideMerge(observeRun.pipe(Layer.provide([ThreadStore.sqlite(filename), provider]))),
    Layer.provide([
      workTools,
      Layer.succeed(ModelSettings, configuration),
      ToolWorkingDirectory.layer(cwd),
      ToolOutputSpill.layer(),
    ]),
  )
