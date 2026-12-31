import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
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
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { agentSource, findAgentCall } from './decision-agent-source.ts'
import type { AgentDecisionReceipt, RunEnd } from './decision-agent-source.ts'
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
      author: Schema.NullOr(ProjectDecision.fields.author.schema),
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

const activePolicy = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, thread: ThreadId) {
  const settings = yield* readObserver(sql)

  if (!settings.observer.enabled) {
    return undefined
  }

  const policy = yield* readPolicy(sql, thread, settings)

  return policy?.permitted ? { ...policy, observer: settings.observer } : undefined
})

const readEntries = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project: string) {
  const [stored] = yield* sql`SELECT 1 FROM project_decisions WHERE project=${project} LIMIT 1`

  if (!stored) {
    return []
  }

  const records = yield* sql`
    SELECT number, choice, instead, why, replaces, retired, author, created_at AS at,
      CASE WHEN d.thread_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM threads t LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
        WHERE t.id=d.thread_id AND t.archived_at IS NULL AND COALESCE(t.project,t.cwd)=d.project
          AND COALESCE(r.revision,0)=d.revision
      ) THEN json_object('thread',d.thread_id,'sequence',d.sequence,'revision',d.revision) END AS source
    FROM project_decisions d WHERE d.project=${project} ORDER BY number DESC`

  const decisions = yield* entries(records)

  return decisions.map<ProjectDecision>(({ author, ...entry }) =>
    author === null ? entry : { ...entry, author },
  )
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

const cannotRecord = (
  decisions: ProjectDecisions['decisions'],
  text: DecisionText,
  replaces: number | null,
) =>
  decisions.length >= 128 ||
  decisions.some(
    (d) => !d.retired && d.choice === text.choice && (d.number !== replaces || sameText(d, text)),
  )

const record = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, decisions }: ProjectDecisions,
  text: DecisionText,
  replaces: number | null,
  source: DecisionProposal['source'] | null,
  author: DecisionProposal['author'],
) {
  if (cannotRecord(decisions, text, replaces)) {
    return yield* invalid()
  }

  if (replaces !== null) {
    yield* retire(sql, project, replaces)
  }

  const now = yield* Clock.currentTimeMillis

  yield* sql`INSERT INTO project_decisions
      (project,number,choice,instead,why,replaces,thread_id,sequence,revision,created_at,author)
    SELECT project,next_number,${text.choice},${text.instead},${text.why},${replaces},
      ${source?.thread ?? null},${source?.sequence ?? null},${source?.revision ?? null},${now},${author ?? null}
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

  yield* record(sql, state, change.text, proposal.target, proposal.source, proposal.author)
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

  yield* sql`INSERT INTO decision_projects(project,version) VALUES (${project},${crypto.randomUUID()})
    ON CONFLICT(project) DO UPDATE SET version=excluded.version`

  switch (change._tag) {
    case 'Accept':
      return yield* review(sql, state, change)
    case 'Replace':
      return yield* record(sql, state, change.text, change.number, null, 'User')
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

  const observation = Effect.fnUntraced(function* (thread: ThreadId, end: RunEnd) {
    const policy = yield* activePolicy(sql, thread)

    if (!policy) {
      return undefined
    }

    const { project, version, since, observer } = policy
    const input = yield* observationInput(sql, thread, end, since)

    if (!input) {
      return undefined
    }

    const decisions = yield* readEntries(sql, project)

    return {
      ...input,
      project,
      version,
      observer,
      decisions: decisions.filter((d) => !d.retired),
    }
  })

  const agentDraft = Effect.fnUntraced(function* (
    thread: ThreadId,
    runId: RunId,
    toolCallId: ToolCallId,
  ) {
    const policy = yield* activePolicy(sql, thread)

    if (!policy) {
      return undefined
    }

    const { project, version, since } = policy
    const call = { thread, runId, toolCallId }
    const found = yield* findAgentCall(sql, call, since)

    return found
      ? ({ ...call, project, version, ...found } satisfies AgentDecisionReceipt)
      : undefined
  })

  const agentProposal = Effect.fnUntraced(function* (
    thread: ThreadId,
    end: RunEnd,
    draft: DecisionText & AgentDecisionReceipt,
  ) {
    if (thread !== draft.thread) {
      return undefined
    }

    const policy = yield* activePolicy(sql, thread)

    if (!policy || policy.project !== draft.project || policy.version !== draft.version) {
      return undefined
    }

    const { project, version } = policy
    const source = yield* agentSource(sql, draft, end)

    if (!source || cannotRecord(yield* readEntries(sql, project), draft, null)) {
      return undefined
    }

    const { choice, instead, why } = draft

    return {
      project,
      version,
      through: end.sequence,
      proposal: {
        id: crypto.randomUUID(),
        choice,
        instead,
        why,
        operation: 'Add',
        target: null,
        author: 'Agent',
        quote: null,
        source,
      },
    } satisfies PendingDecision
  })

  return {
    settings: transaction(readObserver(sql)).pipe(
      Effect.map(({ version, observer }) => ({ version, observer })),
    ),
    configure: (change: ObserverSettings) => transaction(configure(sql, change)),
    read: (scope: DecisionScope, pending?: PendingDecision) => transaction(read(scope, pending)),
    update: (change: DecisionUpdate, pending?: PendingDecision) =>
      transaction(update(change, pending)),
    observation: (id: ThreadId, end: RunEnd) => transaction(observation(id, end)),
    agentDraft: (thread: ThreadId, runId: RunId, toolCallId: ToolCallId) =>
      transaction(agentDraft(thread, runId, toolCallId)),
    agentProposal: (thread: ThreadId, end: RunEnd, draft: DecisionText & AgentDecisionReceipt) =>
      transaction(agentProposal(thread, end, draft)),
    observed: (entry: Observation) => transaction(saveObservation(sql, entry)),
    unanswered: (ids: ReadonlyArray<string>) =>
      ids.length > 0
        ? Effect.asVoid(transaction(reviewSuggestions(sql, ids, 'Unanswered')))
        : Effect.void,
    closeSuggestions: transaction(closeSuggestions(sql)),
  }
}
