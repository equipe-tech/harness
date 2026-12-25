import { ThreadRules } from '@harness/contracts/thread-lifecycle'
import type { ThreadRuleChange } from '@harness/contracts/thread-lifecycle'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

export const defaultRules: ThreadRules = { inactivityDays: null, merged: false, coordination: true }

const { inactivityDays, merged, coordination } = ThreadRules.fields

const completion = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.NonEmptyString,
    policy: Schema.Struct({ inactivityDays, merged, suggestClosed: Schema.Boolean }),
  }),
)

const decodeCompletion = Schema.decodeUnknownEffect(completion)
const encodeCompletion = Schema.encodeEffect(completion)
const decodeCoordination = Schema.decodeUnknownEffect(Schema.fromJsonString(coordination))
const completionKey = 'completion:'
const coordinationKey = 'coordination'

export const readRules = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly name: string; readonly value: string }>`
    SELECT name, value FROM workspace_settings WHERE name IN (${completionKey}, ${coordinationKey})
  `

  const saved = new Map(rows.map(({ name, value }) => [name, value]))
  const policy = saved.get(completionKey)
  const contact = saved.get(coordinationKey)
  const { inactivityDays, merged } = defaultRules

  const completion =
    policy === undefined
      ? { revision: '0', policy: { inactivityDays, merged } }
      : yield* decodeCompletion(policy)

  const rules: ThreadRules = {
    inactivityDays: completion.policy.inactivityDays,
    merged: completion.policy.merged,
    coordination:
      contact === undefined ? defaultRules.coordination : yield* decodeCoordination(contact),
  }

  return { revision: completion.revision, rules }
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
