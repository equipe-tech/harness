import { ModelProvider, selectModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelSettings } from '@harness/agent-loop/model-provider'
import { projectThreadRun, runLifecycleTags } from '@harness/agent-loop/thread-status'
import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { Data, Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

export const sameThreadSettings = (current: ThreadSettings, next: ThreadSettings) =>
  current.model === next.model && current.thinking === next.thinking && current.speed === next.speed

export const resolveModelSettings = (selection: ThreadSettings) =>
  Effect.flatMap(ModelProvider, ({ models }) =>
    selectModelSettings(
      models.filter(({ retired }) => retired !== true),
      selection,
    ),
  )

export const resolveStoredModelSettings = (selection: ThreadSettings) =>
  Effect.flatMap(ModelProvider, ({ models }) => selectModelSettings(models, selection))

export class ThreadSettingsOpenRun extends Data.TaggedError('ThreadSettingsOpenRun') {}

export const storedThreadSettings = (sql: SqlClient.SqlClient) => {
  const current = SqlSchema.findOne({
    Request: ThreadId,
    Result: ThreadSettings,
    execute: (id) => sql`
      SELECT model, thinking, speed FROM threads WHERE id = ${id}
    `,
  })

  const write = SqlSchema.void({
    Request: Schema.Struct({ id: ThreadId, ...ThreadSettings.fields }),
    execute: ({ id, model, thinking, speed }) => sql`
      UPDATE threads SET model = ${model}, thinking = ${thinking}, speed = ${speed} WHERE id = ${id}
    `,
  })

  const lastLifecycle = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Schema.Struct({
      sequence: ThreadSequence,
      data: Schema.fromJsonString(StoredThreadEventData),
    }),
    execute: (id) => sql`
      SELECT sequence, payload AS data FROM thread_events WHERE thread_id = ${id}
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ${sql.in(runLifecycleTags)} ELSE 1 END
      ORDER BY sequence DESC LIMIT 1
    `,
  })

  const ensureEditable = Effect.fnUntraced(function* (id: ThreadId) {
    const eventTable = yield* sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`

    if (eventTable.length === 0) {
      return
    }

    const last = yield* lastLifecycle(id)

    if (Option.isSome(last)) {
      const { sequence, data } = last.value

      if (projectThreadRun([{ ...data, sequence, recordedAt: null }]).runId !== undefined) {
        return yield* new ThreadSettingsOpenRun()
      }
    }
  })

  const update = (id: ThreadId, next: ThreadSettings) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* current(id)

        if (sameThreadSettings(saved, next)) {
          return
        }

        yield* ensureEditable(id)

        yield* write({ id, ...next })
      }),
    )

  return { ensureEditable, update }
}

export const newThreadDefaults: Omit<typeof ModelSettings.Service, 'systemPrompt'> = {
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}
