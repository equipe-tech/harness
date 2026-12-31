import type { DecisionAnswer } from '@harness/agent-loop/thread-input'
import type { ThreadId } from '@harness/contracts/ids'
import { MemorySource } from '@harness/contracts/memory'
import {
  ObserverSettings,
  ProjectDecision,
  defaultObserver,
} from '@harness/contracts/project-decisions'
import type {
  DecisionProposal,
  DecisionScope,
  DecisionText,
  DecisionUpdate,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { currentProposal, observationInput } from './decision-input.ts'
import type { PendingDecision } from './decision-input.ts'
import { closeSuggestions, reviewSuggestions, saveObservation } from './decision-observations.ts'
import type { Observation } from './decision-observations.ts'

const StoredObserver = Schema.fromJsonString(
  Schema.Struct({ ...ObserverSettings.fields, since: Schema.Natural }),
)

const decodeObserver = Schema.decodeUnknownEffect(StoredObserver)
const encodeObserver = Schema.encodeEffect(StoredObserver)

const entries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...ProjectDecision.fields,
      retired: Schema.BooleanFromBit,
      source: Schema.NullOr(Schema.fromJsonString(MemorySource)),
    }),
  ),
)

const conflict = () => new WorkspaceError({ reason: 'Busy' })
const invalid = () => new WorkspaceError({ reason: 'InvalidInput' })

const unavailable = (cause: unknown) =>
  cause instanceof WorkspaceError ? cause : new WorkspaceError({ reason: 'Unavailable' })

const readObserver = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const [row] = yield* sql`SELECT value FROM workspace_settings WHERE name='decision_observer'`

  return row
    ? yield* decodeObserver(row.value)
    : { observer: defaultObserver, version: 'initial', since: 0 }
})

const readPolicy = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  settings: typeof StoredObserver.Type,
) {
  const [owner] = yield* sql<{
    project: string
    version: string
    since: number
    permitted: number
  }>`
    SELECT COALESCE(t.project,t.cwd) AS project, COALESCE(d.version,'initial') AS version,
      COALESCE(d.since,0) AS since, COALESCE(m.enabled,1) AS permitted
    FROM threads t
    LEFT JOIN projects p ON p.path=COALESCE(t.project,t.cwd)
    LEFT JOIN memory_settings m ON m.scope=COALESCE(t.project,t.cwd)
    LEFT JOIN decision_projects d ON d.project=COALESCE(t.project,t.cwd)
    WHERE t.id=${thread} AND t.coordinator IS NULL AND t.archived_at IS NULL AND p.removed_at IS NULL`

  if (!owner) {
    return undefined
  }

  return {
    project: owner.project,
    version: `${settings.version}:${owner.version}`,
    permitted: owner.permitted === 1,
    since: Math.max(settings.since, owner.since),
  }
})

const readEntries = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project: string) {
  const [stored] = yield* sql`SELECT 1 FROM project_decisions WHERE project=${project} LIMIT 1`

  if (!stored) {
    return []
  }

  const records = yield* sql`
    SELECT number, choice, instead, why, replaces, retired, created_at AS at,
      CASE WHEN d.thread_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM threads t LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
        WHERE t.id=d.thread_id AND t.archived_at IS NULL AND COALESCE(t.project,t.cwd)=d.project
          AND COALESCE(r.revision,0)=d.revision
      ) THEN json_object('thread',d.thread_id,'sequence',d.sequence,'revision',d.revision) END AS source
    FROM project_decisions d WHERE d.project=${project} ORDER BY number DESC`

  return yield* entries(records)
})

const configure = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { observer, version }: ObserverSettings,
) {
  if ((yield* readObserver(sql)).version !== version) {
    return yield* conflict()
  }

  const saved = { observer, version: crypto.randomUUID() }
  const value = yield* encodeObserver({ ...saved, since: yield* Clock.currentTimeMillis })

  yield* sql`INSERT INTO workspace_settings(name, value) VALUES ('decision_observer', ${value})
    ON CONFLICT(name) DO UPDATE SET value=excluded.value`

  return saved
})

const retire = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  number: number,
) {
  const rows = yield* sql`UPDATE project_decisions SET retired=1
    WHERE project=${project} AND number=${number} AND retired=0 RETURNING number`

  if (!rows.length) {
    return yield* conflict()
  }
})

const sameText = (left: DecisionText, right: DecisionText) =>
  left.choice === right.choice && left.instead === right.instead && left.why === right.why

const record = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  state: Pick<ProjectDecisions, 'project' | 'decisions'>,
  text: DecisionText,
  replaces: number | null,
  source: DecisionProposal['source'] | null,
) {
  const { project, decisions } = state

  if (decisions.length >= 128) {
    return yield* invalid()
  }

  const duplicate = decisions.some(
    (d) => !d.retired && d.choice === text.choice && (d.number !== replaces || sameText(d, text)),
  )

  if (duplicate) {
    return yield* invalid()
  }

  if (replaces !== null) {
    yield* retire(sql, project, replaces)
  }

  const now = yield* Clock.currentTimeMillis

  yield* sql`INSERT INTO project_decisions
      (project,number,choice,instead,why,replaces,thread_id,sequence,revision,created_at)
    SELECT project,next_number,${text.choice},${text.instead},${text.why},${replaces},
      ${source?.thread ?? null},${source?.sequence ?? null},${source?.revision ?? null},${now}
    FROM decision_projects WHERE project=${project}`

  yield* sql`UPDATE decision_projects SET next_number=next_number+1 WHERE project=${project}`
})

const review = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  state: ProjectDecisions,
  change: Extract<DecisionUpdate['change'], { _tag: 'Accept' | 'Dismiss' }>,
) {
  const { proposal } = state

  if (!proposal || proposal.id !== change.id) {
    return yield* conflict()
  }

  if (change._tag === 'Dismiss') {
    yield* reviewSuggestions(sql, [proposal.id], 'Dismissed')

    return
  }

  yield* reviewSuggestions(
    sql,
    [proposal.id],
    sameText(change.text, proposal) ? 'Approved' : 'Edited',
  )

  if (proposal.operation === 'Retire') {
    if (!proposal.target) {
      return yield* invalid()
    }

    return yield* retire(sql, state.project, proposal.target)
  }

  yield* record(sql, state, change.text, proposal.target, proposal.source)
})

const forget = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  number: number,
) {
  const removed = yield* sql`DELETE FROM project_decisions
    WHERE project=${project} AND number=${number} AND retired=1 RETURNING number`

  if (!removed.length) {
    return yield* conflict()
  }
})

const advanceProject = (sql: SqlClient.SqlClient, project: string) =>
  sql`INSERT INTO decision_projects(project,version) VALUES (${project},${crypto.randomUUID()})
    ON CONFLICT(project) DO UPDATE SET version=excluded.version`

const validTargets = (
  decisions: ReadonlyArray<ProjectDecision>,
  confirmed: DecisionAnswer['decisions'],
) => {
  const standing = new Set(decisions.flatMap((d) => (d.retired ? [] : [d.number])))

  return confirmed.every(({ replaces }) => replaces === null || standing.delete(replaces))
}

export const recordAnswerDecisions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: MemorySource,
  confirmed: DecisionAnswer['decisions'],
) {
  const { thread } = source
  const { project, version } = confirmed[0]
  const settings = yield* readObserver(sql)
  const policy = yield* readPolicy(sql, thread, settings)

  if (!settings.observer.enabled || !policy?.permitted || policy.project !== project) {
    return yield* invalid()
  }

  if (confirmed.some((entry) => entry.project !== project || entry.version !== version)) {
    return yield* invalid()
  }

  const decisions = yield* readEntries(sql, project)

  if (version !== policy.version || !validTargets(decisions, confirmed)) {
    return yield* conflict()
  }

  yield* advanceProject(sql, project)

  const retiring = new Set(confirmed.map(({ replaces }) => replaces))

  for (const [index, { choice, replaces }] of confirmed.entries()) {
    const current = index === 0 ? decisions : yield* readEntries(sql, project)

    const state = {
      project,
      decisions: current.map((d) =>
        d.number !== replaces && retiring.has(d.number) ? { ...d, retired: true } : d,
      ),
    }

    yield* record(sql, state, { choice, instead: null, why: null }, replaces, source)
  }
})

const modify = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  state: ProjectDecisions,
  change: DecisionUpdate['change'],
) {
  const { project } = state

  if (!state.permitted || !state.observer.enabled) {
    return yield* invalid()
  }

  if (change._tag === 'Dismiss') {
    return yield* review(sql, state, change)
  }

  yield* advanceProject(sql, project)

  switch (change._tag) {
    case 'Accept':
      return yield* review(sql, state, change)
    case 'Replace':
      return yield* record(sql, state, change.text, change.number, null)
    case 'Retire':
      return yield* retire(sql, project, change.number)
    case 'Forget':
      return yield* forget(sql, project, change.number)
  }
})

export const storedDecisions = (sql: SqlClient.SqlClient) => {
  const transaction = <A, E>(program: Effect.Effect<A, E>) =>
    sql.withTransaction(program).pipe(Effect.mapError(unavailable))

  const read = Effect.fnUntraced(function* (scope: DecisionScope, pending?: PendingDecision) {
    const { project, thread } = scope
    const settings = yield* readObserver(sql)
    const policy = yield* readPolicy(sql, thread, settings)

    if (!policy || policy.project !== project) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const { version, permitted } = policy
    const { observer } = settings
    const visible = permitted && observer.enabled

    return {
      ...scope,
      version,
      permitted,
      observer,
      decisions: visible ? yield* readEntries(sql, project) : [],
      proposal: visible ? yield* currentProposal(sql, scope, version, pending) : null,
    } satisfies ProjectDecisions
  })

  const update = Effect.fnUntraced(function* (update: DecisionUpdate, pending?: PendingDecision) {
    const { project, thread, change, version } = update
    const scope = { project, thread }
    const state = yield* read(scope, pending)

    if (version !== state.version) {
      return yield* conflict()
    }

    yield* modify(sql, state, change)

    return yield* read(scope)
  })

  const observation = Effect.fnUntraced(function* (
    thread: ThreadId,
    end: Extract<ThreadEvent, { _tag: 'RunEnded' }>,
  ) {
    const settings = yield* readObserver(sql)

    if (!settings.observer.enabled) {
      return undefined
    }

    const policy = yield* readPolicy(sql, thread, settings)

    if (!policy?.permitted) {
      return undefined
    }

    const { project, version, since } = policy
    const input = yield* observationInput(sql, thread, end, since)

    if (!input) {
      return undefined
    }

    const decisions = yield* readEntries(sql, project)

    return {
      ...input,
      project,
      version,
      observer: settings.observer,
      decisions: decisions.filter((d) => !d.retired),
    }
  })

  return {
    settings: transaction(readObserver(sql)).pipe(
      Effect.map(({ version, observer }) => ({ version, observer })),
    ),
    configure: (change: ObserverSettings) => transaction(configure(sql, change)),
    read: (scope: DecisionScope, pending?: PendingDecision) => transaction(read(scope, pending)),
    update: (change: DecisionUpdate, pending?: PendingDecision) =>
      transaction(update(change, pending)),
    observation: (id: ThreadId, end: Extract<ThreadEvent, { _tag: 'RunEnded' }>) =>
      transaction(observation(id, end)),
    observed: (entry: Observation) => transaction(saveObservation(sql, entry)),
    unanswered: (ids: ReadonlyArray<string>) =>
      ids.length > 0 ? transaction(reviewSuggestions(sql, ids, 'Unanswered')) : Effect.void,
    closeSuggestions: transaction(closeSuggestions(sql)),
  }
}
