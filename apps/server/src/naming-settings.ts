import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import type { NamingChange } from '@harness/contracts/project-folders'
import { NamingSettings, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ModelChoice } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

const defaults: NamingSettings = { automaticTitles: true }

const stored = Schema.fromJsonString(NamingSettings)
const decode = Schema.decodeUnknownEffect(stored)
const encode = Schema.encodeEffect(stored)
const key = 'naming'

export class NamingStore extends Context.Service<
  NamingStore,
  {
    readonly get: Effect.Effect<NamingSettings, WorkspaceError>
    readonly update: (
      change: NamingChange,
      selectableModels: ReadonlyArray<Pick<ModelChoice, 'id'>>,
    ) => Effect.Effect<NamingSettings, WorkspaceError>
  }
>()('@harness/server/NamingStore') {
  static readonly readOnly = Layer.succeed(NamingStore, {
    get: Effect.succeed(defaults),
    update: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly sqlite = (filename: string) =>
    Layer.effect(
      NamingStore,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient

        const get = sql<{ readonly value: string }>`
            SELECT value FROM workspace_settings WHERE name = ${key}
          `.pipe(
          Effect.flatMap(([row]) =>
            row === undefined ? Effect.succeed(defaults) : decode(row.value),
          ),
          Effect.mapError(unavailable),
        )

        return NamingStore.of({
          get,
          update: (change, selectableModels) =>
            Effect.gen(function* () {
              const current = yield* get

              if (
                change.field === 'namingModel' &&
                change.value !== null &&
                current.namingModel !== change.value &&
                !selectableModels.some(({ id }) => id === change.value)
              ) {
                return yield* new WorkspaceError({ reason: 'InvalidSettings' })
              }

              const settings = { ...current, [change.field]: change.value }
              const value = yield* encode(settings)

              yield* sql`
                INSERT INTO workspace_settings (name, value) VALUES (${key}, ${value})
                ON CONFLICT (name) DO UPDATE SET value = excluded.value
              `

              return settings
            }).pipe(
              sql.withTransaction,
              Effect.catchTags({
                SqlError: () => Effect.fail(unavailable()),
                SchemaError: () => Effect.fail(unavailable()),
              }),
            ),
        })
      }),
    ).pipe(Layer.provide(threadDatabaseWriter(filename)))
}
