import {
  ReaderPriority,
  serverDatabase,
  threadDatabaseReader,
  threadDatabaseWriter,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { PullRequest, PullRequestTarget } from '@harness/contracts/pull-request'
import { Context, Effect, Equal, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

export const SavedLink = Schema.Struct({
  thread: ThreadId,
  ...PullRequestTarget.fields,
  source: Schema.Literals(['Branch', 'Manual']),
  branch: Schema.NullOr(Schema.String),
  dismissed: Schema.Literals([0, 1]),
  linkedAt: Schema.Number,
})

export type SavedLink = typeof SavedLink.Type

const ThreadRow = Schema.Struct({
  id: ThreadId,
  cwd: Schema.String,
  project: Schema.String,
  coordinator: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.Number),
  activeAt: Schema.NullOr(Schema.Number),
})

export type ThreadRow = typeof ThreadRow.Type

export const pullRequestKey = ({ owner, name, number }: PullRequestTarget) =>
  `${owner}/${name}#${number}`.toLowerCase()

const decodeLink = Schema.decodeUnknownOption(SavedLink)

const Snapshot = Schema.fromJsonString(PullRequest)

const decodeSnapshot = Schema.decodeUnknownOption(Snapshot)

const encodeSnapshot = Schema.encodeEffect(Snapshot)

const unobserved = (pullRequest: PullRequest) => ({ ...pullRequest, observedAt: 0 })

const schemaVersion = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly schema_version: number }>`PRAGMA schema_version`,
    ([row]) => row?.schema_version,
  )

export const makePullRequestStore = Effect.fnUntraced(function* (database: string) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)
  const server = yield* serverDatabase(database)

  const reader =
    server?.reader ??
    Context.get(yield* Layer.build(threadDatabaseReader(database)), SqlClient.SqlClient)

  const before = yield* schemaVersion(sql)

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_pull_requests (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      owner TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL COLLATE NOCASE,
      number INTEGER NOT NULL,
      source TEXT NOT NULL,
      branch TEXT,
      dismissed INTEGER NOT NULL,
      linked_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, owner, name, number)
    ) STRICT, WITHOUT ROWID
  `

  yield* sql`
    CREATE TABLE IF NOT EXISTS pull_request_observations (
      owner TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL COLLATE NOCASE,
      number INTEGER NOT NULL,
      snapshot TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (owner, name, number)
    ) STRICT, WITHOUT ROWID
  `

  if (!Equal.equals(before, yield* schemaVersion(sql))) {
    yield* Layer.build(ThreadStore.sqlite(database))
  }

  yield* sql`DELETE FROM thread_pull_requests WHERE thread_id NOT IN (SELECT id FROM threads)`

  yield* sql`
    DELETE FROM pull_request_observations AS o WHERE NOT EXISTS (
      SELECT 1 FROM thread_pull_requests l
      WHERE l.owner = o.owner AND l.name = o.name AND l.number = o.number
    )
  `

  const links = new Map<ThreadId, Map<string, SavedLink>>()
  const observations = new Map<string, PullRequest>()

  const remember = (link: SavedLink) => {
    const saved = links.get(link.thread) ?? new Map<string, SavedLink>()

    links.set(link.thread, saved.set(pullRequestKey(link), link))
  }

  const savedLinks = yield* sql`
    SELECT thread_id AS thread, owner, name, number, source, branch, dismissed,
      linked_at AS linkedAt
    FROM thread_pull_requests
  `

  for (const row of savedLinks) {
    const decoded = decodeLink(row)

    if (Option.isSome(decoded)) {
      remember(decoded.value)
    }
  }

  const snapshots = yield* sql<{ readonly snapshot: string }>`
    SELECT snapshot FROM pull_request_observations
  `

  for (const { snapshot } of snapshots) {
    const decoded = decodeSnapshot(snapshot)

    if (Option.isSome(decoded)) {
      observations.set(pullRequestKey(decoded.value), decoded.value)
    }
  }

  const findThreads = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: ThreadRow,
    execute: (ids) => reader`
      SELECT t.id, t.cwd, COALESCE(t.project, t.cwd) AS project, t.coordinator,
        t.archived_at AS archivedAt, ws.last_activity_at AS activeAt
      FROM threads t LEFT JOIN thread_workspace_state ws ON ws.thread_id = t.id
      WHERE (t.coordinator IS NULL AND t.archived_at IS NULL)
        OR t.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
    `,
  })

  const forget = (id: ThreadId) => {
    const forgotten = links.get(id)

    links.delete(id)

    for (const key of forgotten?.keys() ?? []) {
      if (![...links.values()].some((other) => other.has(key))) {
        observations.delete(key)
      }
    }
  }

  const threads = (ids: ReadonlyArray<ThreadId>) =>
    Effect.gen(function* () {
      const wanted = [...new Set([...ids, ...links.keys()])]

      const rows = yield* findThreads(wanted).pipe(
        Effect.provideService(ReaderPriority, 'Maintenance'),
      )

      const found = new Set(rows.map(({ id }) => id))

      wanted.filter((id) => !found.has(id)).forEach(forget)

      return rows
    })

  const observe = (pullRequest: PullRequest) =>
    Effect.gen(function* () {
      const key = pullRequestKey(pullRequest)
      const saved = observations.get(key)

      if (saved !== undefined && Equal.equals(unobserved(saved), unobserved(pullRequest))) {
        observations.set(key, pullRequest)

        return
      }

      const { owner, name, number, observedAt } = pullRequest
      const snapshot = yield* encodeSnapshot(pullRequest)

      yield* sql`
        INSERT INTO pull_request_observations (owner, name, number, snapshot, observed_at)
        VALUES (${owner}, ${name}, ${number}, ${snapshot}, ${observedAt})
        ON CONFLICT (owner, name, number)
        DO UPDATE SET snapshot = excluded.snapshot, observed_at = excluded.observed_at
      `.pipe(Effect.provideService(WriterOperation, 'Observation'))

      observations.set(key, pullRequest)
    })

  const save = (link: SavedLink) =>
    Effect.gen(function* () {
      const { thread, owner, name, number, source, branch, dismissed, linkedAt } = link

      const rows = yield* sql`
        INSERT INTO thread_pull_requests
          (thread_id, owner, name, number, source, branch, dismissed, linked_at)
        SELECT id, ${owner}, ${name}, ${number}, ${source}, ${branch}, ${dismissed}, ${linkedAt}
        FROM threads WHERE id = ${thread}
        ON CONFLICT (thread_id, owner, name, number) DO UPDATE SET
          source = excluded.source, branch = excluded.branch,
          dismissed = excluded.dismissed, linked_at = excluded.linked_at
        RETURNING thread_id
      `

      const written = rows.length > 0

      if (written) {
        remember(link)
      }

      return written
    })

  return {
    threads,
    save,
    observe,
    links: (id: ThreadId): ReadonlyMap<string, SavedLink> => links.get(id) ?? new Map(),
    observation: (target: PullRequestTarget) => observations.get(pullRequestKey(target)),
  }
})

export type PullRequestStore = Effect.Success<ReturnType<typeof makePullRequestStore>>
