import { Database } from 'bun:sqlite'

import type { ThreadEvent } from '@harness/contracts/thread-event'

import { originalPayload } from '../../../packages/agent-loop/src/stored-tool-output.ts'
import type { HistorySource, Inputs, StoredRow } from './model-context-inputs.ts'

export type HistoryTarget = {
  readonly source: HistorySource
  readonly database: string
  readonly threadId: string
}

export type History = HistoryTarget & {
  readonly systemPrompt: string
  readonly delegates: boolean
  readonly modelId: string
  readonly events: ReadonlyArray<ThreadEvent>
  readonly characters: number
  readonly marks?: ReadonlyArray<number>
}

const snapshotUri = (path: string) =>
  `file:${path.split('/').map(encodeURIComponent).join('/')}?immutable=1`

const openDatabase = async ({ source, database }: Omit<HistoryTarget, 'threadId'>) => {
  if (source === 'saved') {
    return new Database(database, { readonly: true })
  }

  if (await Bun.file(`${database}-wal`).exists()) {
    throw new Error(`${database} has a WAL file. Use a checkpointed snapshot.`)
  }

  return new Database(snapshotUri(database), { readonly: true })
}

const withDatabase = async <A>(
  target: Omit<HistoryTarget, 'threadId'>,
  read: (db: Database) => A,
): Promise<A> => {
  const db = await openDatabase(target)

  try {
    return read(db)
  } finally {
    db.close()
  }
}

export const snapshotTargets = (database: string) =>
  withDatabase({ source: 'snapshot', database }, (db) =>
    db
      .query<{ id: string }, []>(
        'SELECT id FROM threads WHERE EXISTS (SELECT 1 FROM thread_events WHERE thread_id = id) ORDER BY id',
      )
      .all()
      .map(({ id }): HistoryTarget => ({ source: 'snapshot', database, threadId: id })),
  )

type ThreadRow = {
  readonly systemPrompt: string
  readonly coordinator: string | null
  readonly model: string
}

const latestModel = (events: ReadonlyArray<ThreadEvent>) =>
  events.findLast(
    (event): event is Extract<ThreadEvent, { _tag: 'ResponseEnded' }> =>
      event._tag === 'ResponseEnded',
  )?.model

export const loadHistory = (target: HistoryTarget, inputs: Inputs) =>
  withDatabase(target, (db): History => {
    const thread = db
      .query<ThreadRow, [string]>(
        'SELECT system_prompt AS systemPrompt, coordinator, model FROM threads WHERE id = ?',
      )
      .get(target.threadId)

    if (thread === null) {
      throw new Error(`${target.database} has no thread ${target.threadId}`)
    }

    const rows = db
      .query<StoredRow, [string]>(
        'SELECT *, recorded_at AS recordedAt FROM thread_events WHERE thread_id = ? ORDER BY sequence',
      )
      .all(target.threadId)
      .map((row) => ({ ...row, payload: originalPayload(row) }))

    const events = rows.map(inputs.decodeEvent)

    return {
      ...target,
      systemPrompt: thread.systemPrompt,
      delegates: thread.coordinator === null,
      modelId: latestModel(events) ?? thread.model,
      events,
      characters: rows.reduce((sum, { payload }) => sum + payload.length, 0),
    }
  })

const cellFlags = (event: ThreadEvent) => {
  if (event._tag === 'CellStarted') {
    return event.replayOf ? ['replayCells'] : []
  }

  if (event._tag === 'CellOutputLost') {
    return [event.replayOf ? 'lostReplayOutputs' : 'lostOutputs']
  }

  if (event._tag !== 'CellEnded' || event.status !== 'InterruptedByRestart') {
    return []
  }

  return [event.replayOf ? 'interruptedReplays' : 'interruptedCells']
}

const inputFlags = (event: ThreadEvent) => {
  if (event._tag !== 'InputQueued') {
    return []
  }

  const continuation = event.background ? 'backgroundContinuations' : 'continuations'

  return [
    ...event.attachments.map(() => 'inputImages'),
    ...(event.continuation ? [continuation] : []),
  ]
}

const deliveryFlags = (event: ThreadEvent, code: ReadonlySet<string>) => {
  if (event._tag !== 'ToolCallFinished') {
    return []
  }

  const { cellDelivery } = event

  const legacy =
    !event.nested &&
    !cellDelivery &&
    event.outcome._tag === 'Completed' &&
    code.has(event.toolCallId)

  return [
    ...(cellDelivery?.images ?? []).map(() => 'cellImages'),
    ...(cellDelivery?.status === 'Yielded' ? ['yieldedDeliveries'] : []),
    ...(legacy ? ['legacyDeliveries'] : []),
  ]
}

const runFlags = (event: ThreadEvent) => {
  if (event._tag === 'HistoryCompacted') {
    return [`compaction${event.reason}`]
  }

  if (event._tag === 'CommandSessionClosed' && event.reason === 'Lost') {
    return ['lostSessions']
  }

  return event._tag === 'ProviderAccountBound' && event.fallbackFrom ? ['accountFallbacks'] : []
}

const sortedCounts = (counts: ReadonlyMap<string, number>) =>
  Object.fromEntries([...counts].toSorted(([left], [right]) => left.localeCompare(right)))

export const historyFeatures = (events: ReadonlyArray<ThreadEvent>) => {
  const tags = new Map<string, number>()
  const flags = new Map<string, number>()
  const code = new Set<string>()

  for (const event of events) {
    tags.set(event._tag, (tags.get(event._tag) ?? 0) + 1)

    if (
      event._tag === 'ItemCompleted' &&
      event.item._tag === 'ToolCall' &&
      (event.item.name === 'exec' || event.item.name === 'wait')
    ) {
      code.add(event.item.toolCallId)
    }

    const eventFlags = [
      ...cellFlags(event),
      ...inputFlags(event),
      ...deliveryFlags(event, code),
      ...runFlags(event),
    ]

    for (const flag of eventFlags) {
      flags.set(flag, (flags.get(flag) ?? 0) + 1)
    }
  }

  return { tags: sortedCounts(tags), flags: sortedCounts(flags) }
}

const countedTags = {
  compactions: 'HistoryCompacted',
  questions: 'QuestionAnswered',
  delegations: 'TaskDelegated',
  finishedTasks: 'TaskFinished',
  workerMessages: 'WorkerMessaged',
  lostOutputs: 'CellOutputLost',
  withheld: 'AttachmentsWithheld',
  cancellations: 'RunCancelled',
  instructions: 'InstructionsLoaded',
  closedSessions: 'CommandSessionClosed',
} as const

const flaggedTags = {
  interruptedCells: 'CellEnded',
  inputImages: 'InputQueued',
  cellImages: 'ToolCallFinished',
} as const

type Feature = keyof typeof countedTags | keyof typeof flaggedTags | 'worker'

type Candidate = {
  readonly threadId: string
  events: number
  characters: number
  readonly features: Partial<Record<Feature, number>>
}

type TagCount = {
  readonly threadId: string
  readonly tag: string
  readonly count: number
  readonly characters: number
  readonly flagged: number
}

const tagScan = `
  SELECT thread_id AS threadId, tag, COUNT(*) AS count, SUM(characters) AS characters, SUM(flagged) AS flagged
  FROM (
    SELECT thread_id, tag, coalesce(
      CASE WHEN tag = 'ToolCallFinished' AND json_valid(payload)
        THEN json_extract(payload, '$.outcome.zstd.characters') END,
      length(payload)
    ) AS characters,
      CASE tag
        WHEN 'CellEnded' THEN instr(payload, '"InterruptedByRestart"') > 0
        WHEN 'InputQueued' THEN instr(payload, '"attachments":[{') > 0
        WHEN 'ToolCallFinished' THEN instr(payload, '"images":[{') > 0
        ELSE 0
      END AS flagged
    FROM (
      SELECT thread_id, payload, substr(payload, 10, instr(substr(payload, 10, 40), '"') - 1) AS tag
      FROM thread_events
    )
  )
  GROUP BY thread_id, tag`

const featureCounts = ({ tag, count, flagged }: TagCount) => [
  ...Object.entries(countedTags).flatMap(([feature, counted]) =>
    counted === tag ? [[feature, count] as const] : [],
  ),
  ...Object.entries(flaggedTags).flatMap(([feature, counted]) =>
    counted === tag && flagged > 0 ? [[feature, flagged] as const] : [],
  ),
]

const scanCandidates = (db: Database) => {
  const candidates = new Map<string, Candidate>()

  for (const row of db.query<TagCount, []>(tagScan).all()) {
    const candidate = candidates.get(row.threadId) ?? {
      threadId: row.threadId,
      events: 0,
      characters: 0,
      features: {},
    }

    candidate.events += row.count
    candidate.characters += row.characters

    Object.assign(candidate.features, Object.fromEntries(featureCounts(row)))

    candidates.set(row.threadId, candidate)
  }

  const workers = db
    .query<{ id: string }, []>('SELECT id FROM threads WHERE coordinator IS NOT NULL')
    .all()

  for (const { id } of workers) {
    const candidate = candidates.get(id)

    if (candidate) {
      candidate.features.worker = 1
    }
  }

  return [...candidates.values()]
}

const preferenceCap = 10

const preference = (candidate: Candidate, covered: ReadonlySet<string>) => {
  const fresh = Object.keys(candidate.features).filter((feature) => !covered.has(feature)).length
  const compactions = Math.min(candidate.features.compactions ?? 0, preferenceCap)

  return [fresh * preferenceCap * 2 + compactions, compactions, -candidate.events] as const
}

const prefers = (
  left: readonly [number, number, number],
  right: readonly [number, number, number],
) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]

const chooseCandidates = (candidates: ReadonlyArray<Candidate>, count: number) => {
  const chosen: Array<Candidate> = []
  const covered = new Set<string>()
  const remaining = new Set(candidates)

  while (chosen.length < count && remaining.size > 0) {
    const [best] = [...remaining].toSorted(
      (left, right) =>
        prefers(preference(right, covered), preference(left, covered)) ||
        left.threadId.localeCompare(right.threadId),
    )

    if (best === undefined) {
      break
    }

    chosen.push(best)

    remaining.delete(best)

    for (const feature of Object.keys(best.features)) {
      covered.add(feature)
    }
  }

  return chosen
}

export const selectTargets = (database: string, count: number) =>
  withDatabase({ source: 'saved', database }, (db) => {
    const chosen = chooseCandidates(scanCandidates(db), count)

    return {
      selected: chosen,
      targets: chosen.map(({ threadId }): HistoryTarget => ({
        source: 'saved',
        database,
        threadId,
      })),
    }
  })
