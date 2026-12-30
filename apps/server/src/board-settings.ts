import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

const setting = 'board'
const stored = Schema.fromJsonString(Schema.Boolean)
const decode = Schema.decodeUnknownEffect(stored)
const encode = Schema.encodeEffect(stored)

const readBoardSetting = (database: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const [row] = yield* sql<{ readonly value: string }>`
      SELECT value FROM workspace_settings WHERE name = ${setting}
    `

    return row === undefined ? false : yield* decode(row.value)
  }).pipe(
    Effect.provide(threadDatabaseReader(database)),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning('Could not read the board setting.', { error }), false),
    ),
  )

const saveBoardSetting = (database: string, enabled: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const value = yield* encode(enabled)

    yield* sql`
      INSERT INTO workspace_settings (name, value) VALUES (${setting}, ${value})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value
    `
  }).pipe(Effect.provide(threadDatabaseWriter(database)), Effect.mapError(unavailable))

export class BoardSettings extends Context.Service<
  BoardSettings,
  {
    readonly get: Effect.Effect<boolean, WorkspaceError>
    readonly set: (enabled: boolean) => Effect.Effect<boolean, WorkspaceError>
  }
>()('@harness/server/BoardSettings') {
  static readonly readOnly = Layer.succeed(BoardSettings, {
    get: Effect.succeed(true),
    set: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}

export const makeBoardSettings = Effect.fnUntraced(function* (database: string) {
  let current = yield* readBoardSetting(database)

  return {
    enabled: () => current,
    service: BoardSettings.of({
      get: Effect.sync(() => current),
      set: (enabled) =>
        saveBoardSetting(database, enabled).pipe(
          Effect.map(() => {
            current = enabled

            return enabled
          }),
          Effect.uninterruptible,
        ),
    }),
  }
})
