import { ThreadRules } from '@harness/contracts/thread-lifecycle'
import type { ThreadRuleChange } from '@harness/contracts/thread-lifecycle'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

export const defaultRules: ThreadRules = { inactivityDays: null, merged: false, coordination: true }

const { inactivityDays, merged } = ThreadRules.fields

const completion = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.NonEmptyString,
    policy: Schema.Struct({ inactivityDays, merged, suggestClosed: Schema.Boolean }),
  }),
)

const decodeCompletion = Schema.decodeUnknownOption(completion)
const encodeCompletion = Schema.encodeEffect(completion)
const completionKey = 'completion:'
const coordinationKey = 'coordination'

export const readRules = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly name: string; readonly value: string }>`
    SELECT name, value FROM workspace_settings WHERE name IN (${completionKey}, ${coordinationKey})
  `

  const saved = new Map(rows.map(({ name, value }) => [name, value]))

  const { revision, policy } = Option.getOrElse(decodeCompletion(saved.get(completionKey)), () => ({
    revision: '0',
    policy: defaultRules,
  }))

  const rules: ThreadRules = {
    inactivityDays: policy.inactivityDays,
    merged: policy.merged,
    coordination: saved.get(coordinationKey) !== 'false',
  }

  return { revision, rules }
}, Effect.mapError(unavailable))

export const saveRule = (sql: SqlClient.SqlClient, change: ThreadRuleChange) =>
  Effect.gen(function* () {
    const { rules: current } = yield* readRules(sql)
    const rules: ThreadRules = { ...current, [change.field]: change.value }

    const [name, value] =
      change.field === 'coordination'
        ? [coordinationKey, JSON.stringify(change.value)]
        : [
            completionKey,
            yield* encodeCompletion({
              revision: crypto.randomUUID(),
              policy: {
                inactivityDays: rules.inactivityDays,
                merged: rules.merged,
                suggestClosed: false,
              },
            }),
          ]

    yield* sql`
      INSERT INTO workspace_settings (name, value) VALUES (${name}, ${value})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value
    `

    return rules
  }).pipe(sql.withTransaction, Effect.mapError(unavailable))
