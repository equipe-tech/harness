import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelSettings } from '@harness/agent-loop/model-provider'
import { projectThreadRun, runLifecycleTags } from '@harness/agent-loop/thread-status'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { Data, Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

export const ThreadSettings = Schema.Struct({
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
  speed: Schema.NonEmptyString,
})

export type ThreadSettings = typeof ThreadSettings.Type

export const sameThreadSettings = (current: ThreadSettings, next: ThreadSettings) =>
  current.model === next.model && current.thinking === next.thinking && current.speed === next.speed

class InvalidModelSelection extends Data.TaggedError('InvalidModelSelection')<{
  readonly field: keyof ThreadSettings
  readonly value: string
  readonly choices: ReadonlyArray<string>
}> {}

type ModelOptions<Thinking, Speed> = {
  readonly id: string
  readonly thinkingLevels: ReadonlyArray<Thinking>
  readonly speeds: ReadonlyArray<Speed>
}

export const selectModelSettings = Effect.fnUntraced(function* <
  Thinking extends string,
  Speed extends string,
>(models: ReadonlyArray<ModelOptions<Thinking, Speed>>, selection: ThreadSettings) {
  const model = models.find(({ id }) => id === selection.model)

  if (!model) {
    return yield* new InvalidModelSelection({
      field: 'model',
      value: selection.model,
      choices: models.map(({ id }) => id),
    })
  }

  const thinking = model.thinkingLevels.find((level) => level === selection.thinking)

  if (!thinking) {
    return yield* new InvalidModelSelection({
      field: 'thinking',
      value: selection.thinking,
      choices: model.thinkingLevels,
    })
  }

  const speed = model.speeds.find((value) => value === selection.speed)

  if (!speed) {
    return yield* new InvalidModelSelection({
      field: 'speed',
      value: selection.speed,
      choices: model.speeds,
    })
  }

  return { model: model.id, thinking, speed }
})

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
      data: Schema.fromJsonString(ThreadEventData),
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
