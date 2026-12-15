import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { pendingInput, runAccount } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ProviderName } from '@harness/contracts/provider-account'
import { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { ResumeSchedule, SetQuotaResume, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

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

export const quotaPause = (events: ReadonlyArray<ThreadEvent>) => {
  const last = events.at(-1)

  if (
    last?._tag !== 'RunPaused' ||
    last.reason !== 'UsageLimitReached' ||
    pendingInput(events).length > 0 ||
    projectPendingQuestion(events, last.runId) !== undefined
  ) {
    return
  }

  const account = Option.getOrUndefined(runAccount(events, last.runId))

  return account === undefined
    ? undefined
    : { account, runId: last.runId, stopSequence: last.sequence }
}

export const resumeDetail = (
  row: {
    readonly coordinator: string | null
    readonly archivedAt: number | null
    readonly resume: ResumeJob | null
  },
  events: ReadonlyArray<ThreadEvent>,
  live: boolean | null,
  enabled: boolean,
): Pick<ThreadDetail, 'quotaResume'> => {
  if (!enabled || live !== false || row.coordinator !== null || row.archivedAt !== null) {
    return {}
  }

  const pause = quotaPause(events)

  if (!pause) {
    return {}
  }

  const { resume } = row
  const scheduled = resume?.runId === pause.runId && resume.stopSequence === pause.stopSequence

  return {
    quotaResume: {
      account: pause.account,
      ...(scheduled && { schedule: { token: resume.token, resetsAt: resume.resetsAt } }),
    },
  }
}

export const makeQuotaResumeStore = Effect.fnUntraced(function* (database: string) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_quota_resumes (
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      job TEXT NOT NULL
    ) STRICT, WITHOUT ROWID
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
        WHERE id = ${job.id} AND archived_at IS NULL AND coordinator IS NULL AND model = ${job.model}
          AND (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${job.id}) = ${job.stopSequence}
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
          AND (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${job.id}) = ${job.stopSequence}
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
        AND (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${target.id}) = ${target.stopSequence}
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

  return {
    saved: yield* list(undefined),
    save,
    postpone: update,
    claim: (job: ResumeJob) => update(job, job),
    remove,
    cancel,
  }
})
