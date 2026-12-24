import { CompletionDraft } from '@harness/contracts/thread-lifecycle'
import type { CompletionPolicy, CompletionSettings } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

const off: CompletionPolicy = { inactivityDays: null, merged: false, suggestClosed: false }
const prefix = 'completion:'
const key = (project: string | null) => prefix + (project ?? '')
const valid = Schema.is(CompletionDraft)

const stored = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.String.check(Schema.isUUID(4)),
    policy: CompletionDraft.fields.policy,
  }),
)

const decode = Schema.decodeUnknownOption(stored)
const encode = Schema.encodeEffect(stored)

const automatic = (policy: CompletionPolicy) => policy.merged || policy.inactivityDays !== null

const checkProject = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string | null,
) {
  if (project === null) {
    return
  }

  const rows = yield* sql`
    SELECT 1 WHERE COALESCE(
      (SELECT removed_at IS NULL FROM projects WHERE path = ${project}),
      EXISTS (SELECT 1 FROM threads WHERE project = ${project})
      OR EXISTS (SELECT 1 FROM threads WHERE project IS NULL AND cwd = ${project})
    )
  `

  if (!project || rows.length === 0) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }
})

export const readPolicies = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  scope?: string | null,
) {
  const rows = yield* sql<{ readonly name: string; readonly value: string }>`
    SELECT name, value FROM workspace_settings WHERE ${
      scope === undefined ? sql`name GLOB 'completion:*'` : sql`name IN (${prefix}, ${key(scope)})`
    }
  `

  const entries = new Map(rows.map(({ name, value }) => [name, decode(value)]))
  const entry = (name: string) => entries.get(name) ?? Option.some({ revision: '0', policy: null })
  const global = entry(prefix)

  if (Option.isNone(global)) {
    return yield* unavailable()
  }

  const { policy, revision } = global.value
  const inherited = policy ?? off

  const settings = (project: string | null): CompletionSettings | undefined => {
    if (project === null) {
      return { project, policy: inherited, revision, inherited: off }
    }

    const local = entry(key(project))

    if (Option.isNone(local)) {
      return undefined
    }

    return {
      project,
      policy: local.value.policy,
      inherited,
      revision: revision + ':' + local.value.revision,
    }
  }

  const enabled = (proposal?: CompletionPolicy) =>
    proposal
      ? automatic(proposal) || proposal.suggestClosed
      : [...entries.values()].some(
          (value) =>
            Option.isSome(value) && value.value.policy !== null && automatic(value.value.policy),
        )

  return { settings, enabled }
})

export const currentPolicy = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string | null,
) {
  yield* checkProject(sql, project)

  const policies = yield* readPolicies(sql, project)

  return policies.settings(project) ?? (yield* unavailable())
})

export const checkDraft = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  draft: CompletionDraft,
) {
  if (!valid(draft) || (draft.project === null && draft.policy === null)) {
    return yield* new WorkspaceError({ reason: 'InvalidSettings' })
  }

  const current = yield* currentPolicy(sql, draft.project)

  if (current.revision !== draft.revision) {
    return yield* new WorkspaceError({ reason: 'Busy' })
  }

  return draft.policy ?? current.inherited
})

export const savePolicy = (sql: SqlClient.SqlClient, draft: CompletionDraft) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* checkDraft(sql, draft)

      const value = yield* encode({ policy: draft.policy, revision: crypto.randomUUID() }).pipe(
        Effect.mapError(unavailable),
      )

      yield* sql`
        INSERT INTO workspace_settings (name, value) VALUES (${key(draft.project)}, ${value})
        ON CONFLICT (name) DO UPDATE SET value = excluded.value
      `

      return yield* currentPolicy(sql, draft.project)
    }),
  )
