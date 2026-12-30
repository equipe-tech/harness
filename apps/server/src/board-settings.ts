import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schedule, Schema } from 'effect'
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
  }).pipe(Effect.provide(threadDatabaseReader(database)), Effect.mapError(unavailable))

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
  let current: boolean | undefined

  const load = Effect.suspend(() =>
    current === undefined
      ? Effect.map(readBoardSetting(database), (saved) => (current ??= saved))
      : Effect.succeed(current),
  )

  yield* load.pipe(
    Effect.tapError((error) => Effect.logWarning('Could not read the board setting.', { error })),
    Effect.catch(() =>
      load.pipe(
        Effect.delay('5 seconds'),
        Effect.retry(Schedule.spaced('30 seconds')),
        Effect.forkScoped,
      ),
    ),
  )

  return {
    enabled: () => current ?? false,
    service: BoardSettings.of({
      get: load,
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
