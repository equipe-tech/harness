import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ProjectNamingSettings, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ModelChoice } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

const defaults: ProjectNamingSettings = { automaticTitles: true, branchNaming: 'message' }

const stored = Schema.fromJsonString(ProjectNamingSettings)
const decode = Schema.decodeUnknownEffect(stored)
const encode = Schema.encodeEffect(stored)
const key = (project: string) => `project_naming:${project}`

export class ProjectNamingStore extends Context.Service<
  ProjectNamingStore,
  {
    readonly get: (project: string) => Effect.Effect<ProjectNamingSettings, WorkspaceError>
    readonly set: (
      project: string,
      settings: ProjectNamingSettings,
      selectableModels: ReadonlyArray<Pick<ModelChoice, 'id'>>,
    ) => Effect.Effect<ProjectNamingSettings, WorkspaceError>
  }
>()('@harness/server/ProjectNamingStore') {
  static readonly readOnly = Layer.succeed(ProjectNamingStore, {
    get: () => Effect.succeed(defaults),
    set: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly sqlite = (filename: string) =>
    Layer.effect(
      ProjectNamingStore,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient

        const get = (project: string) =>
          sql<{ readonly value: string }>`
            SELECT value FROM workspace_settings WHERE name = ${key(project)}
          `.pipe(
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.succeed(defaults) : decode(row.value),
            ),
            Effect.mapError(unavailable),
          )

        return ProjectNamingStore.of({
          get,
          set: (project, settings, selectableModels) =>
            Effect.gen(function* () {
              const model = settings.namingModel

              if (
                typeof model === 'string' &&
                !selectableModels.some(({ id }) => id === model) &&
                (yield* get(project)).namingModel !== model
              ) {
                return yield* new WorkspaceError({ reason: 'InvalidSettings' })
              }

              const value = yield* encode(settings)

              yield* sql`
                INSERT INTO workspace_settings (name, value) VALUES (${key(project)}, ${value})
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
    ).pipe(Layer.provide(SqliteClient.layer({ filename })))
}

export const getProjectNamingSettings = (project: string) =>
  Effect.flatMap(ProjectNamingStore, (store) => store.get(project))
