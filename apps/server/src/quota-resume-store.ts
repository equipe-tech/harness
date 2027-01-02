import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ProviderName } from '@harness/contracts/provider-account'
import { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { ResumeSchedule, SetQuotaResume, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { pauseNeutralTags, quotaPause, teamPauseNeutralTags } from './quota-pause.ts'
import { isWorkerRow } from './worker-row.ts'
import { unavailable } from './workspace-unavailable.ts'

const ResumeJob = Schema.Struct({
  id: SetQuotaResume.fields.id,
  runId: SetQuotaResume.fields.runId,
  stopSequence: SetQuotaResume.fields.stopSequence,
  ...ResumeSchedule.fields,
  account: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  provider: ProviderName,
  windows: Schema.NonEmptyArray(Quota.fields.window),
})

export type ResumeJob = typeof ResumeJob.Type

export const storedResume = Schema.fromJsonString(ResumeJob)

const encode = Schema.encodeEffect(storedResume)

const requireJob = (rows: ReadonlyArray<unknown>) =>
  rows.length > 0 ? Effect.void : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))

const scheduledReset = ({ token, resetsAt, windows }: ResumeJob) => ({
  token,
  resetsAt,
  ...(windows.length === 1 && { window: windows[0] }),
})

export const resumeDetail = (
  row: {
    readonly coordinator: string | null
    readonly sideAccess?: string | null
    readonly archivedAt: number | null
    readonly resume: ResumeJob | null
  },
  events: ReadonlyArray<ThreadEvent>,
  live: boolean | null,
  enabled: boolean,
): Pick<ThreadDetail, 'quotaResume'> => {
  if (!enabled || live !== false || isWorkerRow(row) || row.archivedAt !== null) {
    return {}
  }

  const pause = quotaPause(events)

  if (!pause) {
    return {}
  }

  const { resume } = row

  const scheduled =
    resume?.runId === pause.runId &&
    resume.stopSequence === pause.stopSequence &&
    resume.account === pause.account

  return {
    quotaResume: {
      ...pause,
      ...(scheduled && { schedule: scheduledReset(resume) }),
    },
  }
}

export const quotaResumeTable = `CREATE TABLE IF NOT EXISTS thread_quota_resumes (
  thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  job TEXT NOT NULL
) STRICT, WITHOUT ROWID`

export const makeQuotaResumeStore = Effect.fnUntraced(function* (database: string) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* sql.unsafe(quotaResumeTable)

  const paused = (id: string, stopSequence: number) => sql`
    EXISTS (
      SELECT 1 FROM thread_events p WHERE p.thread_id = ${id} AND p.sequence = ${stopSequence}
        AND json_extract(p.payload, '$._tag') = 'RunPaused' AND NOT EXISTS (
          SELECT 1 FROM thread_events e WHERE e.thread_id = p.thread_id AND e.sequence > p.sequence
            AND (json_extract(e.payload, '$.continuation') IS NOT NULL
              OR CASE WHEN json_type(p.payload, '$.teamLimit') IS NULL
                THEN json_extract(e.payload, '$._tag') NOT IN ${sql.in(pauseNeutralTags)}
                ELSE json_extract(e.payload, '$._tag') NOT IN ${sql.in(teamPauseNeutralTags)}
                  AND json_type(e.payload, '$.nested') IS NULL
              END)
        )
    )
  `

  const list = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ job: storedResume }),
    execute: () => sql`SELECT job FROM thread_quota_resumes`,
  })

  const save = (job: ResumeJob) =>
    Effect.gen(function* () {
      const value = yield* encode(job)

      const rows = yield* sql`
        INSERT INTO thread_quota_resumes (thread_id, job)
        SELECT id, ${value} FROM threads
        WHERE id = ${job.id} AND archived_at IS NULL AND (coordinator IS NULL OR side_access IS NOT NULL)
          AND model = ${job.model}
          AND ${paused(job.id, job.stopSequence)}
        ON CONFLICT (thread_id) DO UPDATE SET job = excluded.job
        WHERE json_extract(job, '$.stopSequence') < ${job.stopSequence}
        RETURNING thread_id
      `

      return rows.length > 0
    }).pipe(Effect.mapError(unavailable))

  const matches = (target: Omit<SetQuotaResume, 'change'>, token: string) => sql`
    thread_id = ${target.id} AND json_extract(job, '$.token') = ${token}
      AND json_extract(job, '$.runId') = ${target.runId}
      AND json_extract(job, '$.stopSequence') = ${target.stopSequence}
  `

  const current = (job: ResumeJob) => sql`
    ${matches(job, job.token)} AND json_extract(job, '$.resetsAt') = ${job.resetsAt}
  `

  const update = (job: ResumeJob, next: ResumeJob) =>
    Effect.gen(function* () {
      const value = yield* encode(next)

      return yield* sql`
        UPDATE thread_quota_resumes SET job = ${value} WHERE ${current(job)}
          AND ${paused(job.id, job.stopSequence)}
        RETURNING thread_id
      `
    }).pipe(Effect.mapError(unavailable), Effect.flatMap(requireJob))

  const remove = (job: ResumeJob) =>
    sql`DELETE FROM thread_quota_resumes WHERE ${current(job)}`.pipe(
      Effect.mapError(unavailable),
      Effect.asVoid,
    )

  const cancel = (
    target: Omit<SetQuotaResume, 'change'>,
    token: string,
    live: Effect.Effect<boolean, WorkspaceError>,
  ) =>
    sql`
      DELETE FROM thread_quota_resumes WHERE ${matches(target, token)}
        AND ${paused(target.id, target.stopSequence)}
      RETURNING thread_id
    `.pipe(
      Effect.flatMap(requireJob),
      Effect.andThen(live),
      Effect.filterOrFail(
        (running) => !running,
        () => new WorkspaceError({ reason: 'Busy' }),
      ),
      sql.withTransaction,
      Effect.catchTag('SqlError', () => Effect.fail(unavailable())),
      Effect.asVoid,
    )

  const scheduled = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ job: storedResume }),
    execute: (id) => sql`SELECT job FROM thread_quota_resumes WHERE thread_id = ${id}`,
  })

  const find = (id: string) =>
    scheduled(id).pipe(
      Effect.map(([row]) => row?.job),
      Effect.mapError(unavailable),
    )

  return {
    saved: yield* list(undefined),
    find,
    save,
    postpone: update,
    claim: (job: ResumeJob) => update(job, job),
    remove,
    cancel,
  }
})
