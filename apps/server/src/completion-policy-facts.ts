import { lifecycleEvent } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { activePullRequest, PullRequest } from '@harness/contracts/pull-request'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import type { CompletionPolicy } from '@harness/contracts/thread-lifecycle'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient, SqlError } from 'effect/sql'

import { pullRequestKey, SavedLink } from './pull-request-store.ts'

const Candidate = Schema.Struct({
  id: ThreadId,
  project: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
  title: Schema.NullOr(Schema.String),
  derived: Schema.NullOr(Schema.String),
  sequence: Schema.Natural,
  readSequence: Schema.Natural,
  activity: Schema.Natural,
  touched: Schema.NullOr(Schema.Natural),
  manual: Schema.BooleanFromBit,
  lifecycle: Schema.NullOr(Schema.fromJsonString(ThreadLifecycle)),
})

export type Candidate = typeof Candidate.Type

const decode = Schema.decodeUnknownOption(Candidate)

export const candidates = (sql: SqlClient.SqlClient, project: string | null, id?: ThreadId) =>
  sql`
    SELECT t.id, COALESCE(t.project, t.cwd) AS project, t.cwd, t.title,
      w.derived_title AS derived, w.last_sequence AS sequence, t.read_sequence AS readSequence,
      w.last_activity_at AS activity, t.lifecycle_touched_at AS touched, t.lifecycle,
      EXISTS (SELECT 1 FROM thread_pull_requests l WHERE l.thread_id = t.id
        AND l.dismissed = 0 AND l.source = 'Manual') AS manual
    FROM threads t JOIN thread_workspace_state w ON t.id = w.thread_id
    LEFT JOIN projects p ON p.path = COALESCE(t.project, t.cwd)
    WHERE t.archived_at IS NULL AND t.coordinator IS NULL AND t.read_only = 0 AND t.pinned_at IS NULL
      AND p.removed_at IS NULL AND w.last_terminal = 1 AND w.settled_kind <> 'Idle'
      AND t.read_sequence >= COALESCE(w.completed_sequence, 1)
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
      ${project === null ? sql`` : sql`AND COALESCE(t.project, t.cwd) = ${project}`}
      ${id === undefined ? sql`` : sql`AND t.id = ${id}`}
    ORDER BY w.last_activity_at, t.id
  `.pipe(
    Effect.map((rows) =>
      rows
        .flatMap((row) => Option.toArray(decode(row)))
        .filter(
          ({ lifecycle }) => !lifecycle || (lifecycle.state === 'Active' && !lifecycle.never),
        ),
    ),
  )

export const successfulRead = (sql: SqlClient.SqlClient, { id, readSequence }: Candidate) =>
  sql`
    SELECT 1 FROM (
      SELECT sequence, payload FROM thread_events
      WHERE thread_id = ${id} AND ${lifecycleEvent(sql)}
      ORDER BY sequence DESC LIMIT 1
    ) WHERE sequence <= ${readSequence} AND json_extract(payload, '$._tag') = 'RunEnded'
      AND json_type(payload, '$.failure') IS NULL
  `.pipe(Effect.map((rows) => rows.length > 0))

const lastUserActivity = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql<{ readonly at: number | null }>`
    SELECT CASE WHEN COUNT(recorded_at) = COUNT(*) THEN COALESCE(MAX(recorded_at), 0) END AS at
    FROM thread_events INDEXED BY thread_events_input_receipt WHERE thread_id = ${id}
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('InputQueued', 'QuestionAnswered') END
      AND json_type(payload, '$.origin') IS NULL AND json_type(payload, '$.background') IS NULL
  `.pipe(Effect.map(([row]) => row?.at))

const Observation = Schema.Struct({
  ...SavedLink.fields,
  snapshot: Schema.fromJsonString(PullRequest),
  observed: Schema.Natural,
})

const observations = Schema.decodeUnknownEffect(Schema.Array(Observation))

export const linkedRequests = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql`
    SELECT l.thread_id AS thread, l.owner, l.name, l.number, l.source, l.branch,
      l.dismissed, l.linked_at AS linkedAt, o.snapshot, o.observed_at AS observed
    FROM thread_pull_requests l LEFT JOIN pull_request_observations o
      ON l.owner = o.owner AND l.name = o.name AND l.number = o.number
    WHERE l.thread_id = ${id} AND l.dismissed <> 1
    ORDER BY l.owner, l.name, l.number
  `.pipe(Effect.flatMap(observations))

type Observation = typeof Observation.Type

const uncertain = (link: Observation, now: number) =>
  pullRequestKey(link) !== pullRequestKey(link.snapshot) ||
  link.snapshot.observedAt !== link.observed ||
  link.observed > now ||
  link.linkedAt < 0 ||
  link.linkedAt > now ||
  (link.snapshot.mergedAt ?? 0) > link.observed

export type Decision =
  | { readonly outcome: 'Complete'; readonly reason: 'Merged' | 'Inactivity' }
  | { readonly outcome: 'Suggest' | 'Hold'; readonly reason: string }

export const hold = (reason: string): Decision => ({ outcome: 'Hold', reason })

const day = 86_400_000

export const inactive = (
  { activity, lifecycle, touched }: Candidate,
  { inactivityDays }: CompletionPolicy,
  now: number,
) =>
  inactivityDays !== null &&
  Math.max(activity, lifecycle?.at ?? 0, touched ?? 0) <= now - inactivityDays * day

const freshMerge = ({ activity, lifecycle, touched }: Candidate, user: number, merged: number) => {
  if (merged <= Math.max(user, lifecycle?.at ?? 0)) {
    return false
  }

  return touched === null || merged > touched || Math.min(merged, activity) > touched - day
}

const blocked = (
  links: ReadonlyArray<Observation>,
  policy: CompletionPolicy,
  now: number,
): Decision | undefined => {
  if (links.some((link) => uncertain(link, now))) {
    return hold('Pull request status unavailable')
  }

  if (links.some(({ snapshot }) => activePullRequest(snapshot))) {
    return hold('Open pull request')
  }

  if (links.some(({ snapshot }) => snapshot.state === 'Closed')) {
    return policy.suggestClosed &&
      links.some(({ source, snapshot }) => source === 'Manual' && snapshot.state === 'Closed')
      ? { outcome: 'Suggest', reason: 'Closed pull request' }
      : hold('Closed pull request')
  }

  return undefined
}

export const decide = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  candidate: Candidate,
  policy: CompletionPolicy,
  links: ReadonlyArray<Observation>,
  now: number,
): Effect.fn.Return<Decision | 'MissingMergeTime' | undefined, SqlError.SqlError> {
  const protection = blocked(links, policy, now)

  if (protection) {
    return protection
  }

  const manual = links.filter(
    ({ source, snapshot }) => policy.merged && source === 'Manual' && snapshot.state === 'Merged',
  )

  const times = manual.flatMap(({ snapshot }) =>
    snapshot.mergedAt === undefined ? [] : [snapshot.mergedAt],
  )

  const user = times.length > 0 ? yield* lastUserActivity(sql, candidate.id) : undefined
  const known = Schema.is(Schema.Natural)(user)

  if (known && times.some((merged) => freshMerge(candidate, user, merged))) {
    return { outcome: 'Complete', reason: 'Merged' }
  }

  if (inactive(candidate, policy, now)) {
    return { outcome: 'Complete', reason: 'Inactivity' }
  }

  if (times.length > 0 && !known) {
    return hold('User activity unavailable')
  }

  return times.length < manual.length ? 'MissingMergeTime' : undefined
})
