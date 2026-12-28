import { ModelProvider, selectModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelSettings } from '@harness/agent-loop/model-provider'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { lifecycleEvent } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { Data, Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

type AccountSettings = ThreadSettings & { readonly account: string | null }

type AccountUpdate = ThreadSettings & { readonly account?: string | null | undefined }

const sameThreadSettings = (current: ThreadSettings, next: ThreadSettings) =>
  current.model === next.model && current.thinking === next.thinking && current.speed === next.speed

export const sameAccountSettings = (current: AccountSettings, next: AccountSettings) =>
  sameThreadSettings(current, next) && current.account === next.account

export const resolveModelSettings = (selection: ThreadSettings) =>
  Effect.flatMap(ModelProvider, ({ models }) =>
    selectModelSettings(
      models.filter(({ retired }) => retired !== true),
      selection,
    ),
  )

export const resolveStoredModelSettings = (selection: ThreadSettings) =>
  Effect.flatMap(ModelProvider, ({ models }) => selectModelSettings(models, selection))

export class ThreadSettingsOpenRun extends Data.TaggedError('ThreadSettingsOpenRun')<{
  readonly threadId: ThreadId
}> {}

class InvalidAccountSelection extends Data.TaggedError('InvalidAccountSelection')<{
  readonly account: string
}> {}

export const resolveThreadAccount = (
  model: string,
  account: string | null,
  previousModel?: string,
) =>
  Effect.gen(function* () {
    const provider = yield* ModelProvider
    const providerOf = (id: string) => provider.models.find((entry) => entry.id === id)?.provider

    if (account === null) {
      return null
    }

    if (previousModel !== undefined) {
      return providerOf(previousModel) === providerOf(model) ? account : null
    }

    const listed = yield* provider.accounts?.(model, { preferred: account }) ?? Effect.succeed([])

    return listed.some((entry) => entry.id === account && entry.provider === providerOf(model))
      ? account
      : yield* new InvalidAccountSelection({ account })
  })

export const storedThreadSettings = (sql: SqlClient.SqlClient) => {
  const Saved = Schema.Struct({
    ...ThreadSettings.fields,
    account: Schema.NullOr(Schema.NonEmptyString),
  })

  const current = SqlSchema.findOne({
    Request: ThreadId,
    Result: Saved,
    execute: (id) => sql`
      SELECT model, thinking, speed, account FROM threads WHERE id = ${id}
    `,
  })

  const write = SqlSchema.void({
    Request: Schema.Struct({ id: ThreadId, ...Saved.fields }),
    execute: ({ id, model, thinking, speed, account }) => sql`
      UPDATE threads SET model = ${model}, thinking = ${thinking}, speed = ${speed},
        account = ${account} WHERE id = ${id}
    `,
  })

  const hasEvents = sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  )

  const lastLifecycle = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Schema.Struct({
      sequence: ThreadSequence,
      data: Schema.fromJsonString(StoredThreadEventData),
    }),
    execute: (id) => sql`
      SELECT sequence, payload AS data FROM thread_events
      WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      ORDER BY sequence DESC LIMIT 1
    `,
  })

  const openDirectories = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ cwd: Schema.NonEmptyString }),
    execute: () => sql`
      SELECT DISTINCT cwd FROM threads t
      WHERE archived_at IS NULL AND (
        SELECT json_extract(payload, '$._tag') FROM thread_events
        WHERE thread_id = t.id AND ${lifecycleEvent(sql)}
        ORDER BY sequence DESC LIMIT 1
      ) NOT IN ('RunEnded', 'RunCancelled')
    `,
  })

  const openRunDirectories = Effect.gen(function* () {
    if (!(yield* hasEvents)) {
      return []
    }

    return (yield* openDirectories()).map(({ cwd }) => cwd)
  })

  const readRun = Effect.fnUntraced(function* (id: ThreadId) {
    const last = (yield* hasEvents) ? yield* lastLifecycle(id) : Option.none()

    if (Option.isNone(last)) {
      return projectThreadRun([])
    }

    const { sequence, data } = last.value

    return projectThreadRun([{ ...data, sequence, recordedAt: null }])
  })

  const ensureEditable = Effect.fnUntraced(function* (id: ThreadId) {
    if ((yield* sql`SELECT 1 FROM thread_starts WHERE id = ${id}`).length > 0) {
      return yield* new ThreadSettingsOpenRun({ threadId: id })
    }

    if ((yield* readRun(id)).runId !== undefined) {
      return yield* new ThreadSettingsOpenRun({ threadId: id })
    }
  })

  const update = (id: ThreadId, requested: AccountUpdate) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* current(id)

        const next = {
          ...requested,
          account: requested.account === undefined ? saved.account : requested.account,
        }

        if (sameAccountSettings(saved, next)) {
          return
        }

        yield* ensureEditable(id)

        yield* write({ id, ...next })
      }),
    )

  return { ensureEditable, hasEvents, openRunDirectories, readRun, update }
}

export const newThreadDefaults: Omit<typeof ModelSettings.Service, 'systemPrompt'> = {
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}
