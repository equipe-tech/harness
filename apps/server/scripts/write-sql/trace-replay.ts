import type { Database } from 'bun:sqlite'

import { checkpoint, openStorage } from '../event-storage.ts'
import { makeMeasures } from './measures.ts'
import { observeDatabase } from './observed-database.ts'
import type { WatchStatements } from './observed-database.ts'
import { probeRollbacks } from './rollback-probe.ts'
import { applyArm, armSchema, readCensus } from './thread-event-schema.ts'
import type { Arm } from './thread-event-schema.ts'
import { observeWal } from './wal-checkpoints.ts'
import type { CheckpointPolicy } from './wal-checkpoints.ts'
import { appendGroup, appendWrite, statementFails } from './writer-requests.ts'
import { appendOutcome, tableDigests } from './writer-trace.ts'
import type { TraceStep, WriterTrace } from './writer-trace.ts'

export const probes = ['transaction', 'statements'] as const

export const synchronousLevels = ['default', 'off', 'normal', 'full'] as const

type ReplayOptions = {
  readonly arm: Arm
  readonly probe: (typeof probes)[number]
  readonly checkpoint: CheckpointPolicy
  readonly synchronous: (typeof synchronousLevels)[number]
  readonly rollbacks: number
}

const pragma = (db: Database, name: string) => db.prepare(`PRAGMA ${name}`).values()[0]?.[0] ?? null

const createDatabase = async (path: string, start: Uint8Array, arm: Arm) => {
  await Bun.write(path, start)

  using db = openStorage(path, false)

  applyArm(db, arm)

  db.run(`PRAGMA user_version = ${String(pragma(db, 'user_version'))}`)

  checkpoint(db)
}

const openReplay = (path: string, options: ReplayOptions) => {
  const db = openStorage(path, false)

  db.run('PRAGMA busy_timeout = 5000')

  if (options.synchronous !== 'default') {
    db.run(`PRAGMA synchronous = ${options.synchronous}`)
  }

  return db
}

const endedThreads = (step: TraceStep) =>
  step._tag === 'Append'
    ? step.group.flatMap(({ threadId, events }, index) =>
        step.outcomes[index]?._tag === 'Committed' && events.some(({ _tag }) => _tag === 'RunEnded')
          ? [threadId]
          : [],
      )
    : []

const splitPhases = (steps: ReadonlyArray<TraceStep>) => {
  const waiting = new Set(
    steps.flatMap((step) =>
      step._tag === 'Append' ? step.group.map(({ threadId }) => threadId) : [],
    ),
  )

  const last = steps.findIndex((step) => {
    for (const threadId of endedThreads(step)) {
      waiting.delete(threadId)
    }

    return waiting.size === 0
  })

  const warm = steps.slice(last + 1)

  if (last === -1 || !warm.some((step) => step._tag === 'Append')) {
    throw new Error('The trace needs a second turn after the first turn of every thread')
  }

  return { cold: steps.slice(0, last + 1), warm }
}

const describeWorkload = (steps: ReadonlyArray<TraceStep>) => {
  const groups = steps.filter((step) => step._tag === 'Append')
  const members = groups.flatMap(({ group }) => group)
  const events = members.flatMap((write) => write.events)

  return {
    groups: groups.length,
    shared_groups: groups.filter(({ group }) => group.length > 1).length,
    largest_group: groups.reduce((largest, { group }) => Math.max(largest, group.length), 0),
    members: members.length,
    events: events.length,
    event_json_bytes: events.reduce(
      (bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)),
      0,
    ),
    writer_statements: steps.length - groups.length,
  }
}

const replayPhase = async (
  db: Database,
  steps: ReadonlyArray<TraceStep>,
  probe: ReplayOptions['probe'],
  watch: WatchStatements,
  settle: ReturnType<typeof observeWal>,
) => {
  const { record, summary } = makeMeasures()
  let outcomesDiffer = 0
  let statementsDiffer = 0
  let frames = 0

  for (const step of steps) {
    if (step._tag === 'Append') {
      watch(probe === 'statements' ? { record } : undefined)

      const results = await appendGroup(db, step.group.map(appendWrite), record)

      watch(undefined)

      if (!Bun.deepEquals(results.map(appendOutcome), step.outcomes)) {
        outcomesDiffer += 1
      }
    } else if (statementFails(db, step, record) !== step.failed) {
      statementsDiffer += 1
    }

    if (settle !== undefined && !db.inTransaction) {
      frames += settle(record)
    }
  }

  return {
    outcomesDiffer,
    statementsDiffer,
    phase: { measures: summary(), wal_frames: settle === undefined ? null : frames },
  }
}

const pragmas = [
  'synchronous',
  'fullfsync',
  'checkpoint_fullfsync',
  'wal_autocheckpoint',
  'journal_size_limit',
  'page_size',
  'cache_size',
  'mmap_size',
]

type Phase = Awaited<ReturnType<typeof replayPhase>>

const verify = (
  { manifest }: WriterTrace,
  arm: Arm,
  phases: ReadonlyArray<Phase>,
  tables: Readonly<{ [name: string]: string }>,
) => {
  const outcomes = phases.reduce((sum, { outcomesDiffer }) => sum + outcomesDiffer, 0)
  const statements = phases.reduce((sum, { statementsDiffer }) => sum + statementsDiffer, 0)

  const divergent = Object.keys({ ...manifest.tables, ...tables }).filter(
    (name) => manifest.tables[name] !== tables[name],
  )

  const lossy = !armSchema(arm).triggers

  if (
    outcomes > 0 ||
    divergent.includes('thread_events') ||
    (!lossy && (statements > 0 || divergent.length > 0))
  ) {
    throw new Error(
      `The ${arm} replay is not equivalent: ${outcomes} append outcomes and ${statements} statements differ, tables ${divergent.join(', ') || 'match'}`,
    )
  }

  return { divergent_tables: divergent, statements_differ: statements }
}

const verifySpans = (phase: Phase, events: number) => {
  const inserts = phase.phase.measures.insert?.count

  if (inserts !== events) {
    throw new Error(`Timed ${inserts ?? 0} event inserts, expected ${events}`)
  }
}

export const replayTrace = async (trace: WriterTrace, path: string, options: ReplayOptions) => {
  const steps = splitPhases(trace.steps)
  const workload = { cold: describeWorkload(steps.cold), warm: describeWorkload(steps.warm) }

  await createDatabase(path, trace.start, options.arm)

  using db = openReplay(path, options)

  const { counts } = readCensus(db)
  const layout = { pages: pragma(db, 'page_count'), free_pages: pragma(db, 'freelist_count') }
  const settle = observeWal(db, path, options.checkpoint)
  const watch = observeDatabase(db, armSchema(options.arm).hints)

  Bun.gc(true)

  const cold = await replayPhase(db, steps.cold, options.probe, watch, settle)

  const warm = await replayPhase(db, steps.warm, options.probe, watch, settle)

  if (options.probe === 'statements') {
    verifySpans(cold, workload.cold.events)

    verifySpans(warm, workload.warm.events)
  }

  const rollback =
    options.rollbacks === 0 ? null : await probeRollbacks(db, watch, trace.steps, options.rollbacks)

  return {
    schema: counts,
    layout,
    pragmas: Object.fromEntries(pragmas.map((name) => [name, pragma(db, name)])),
    workload,
    phases: { cold: cold.phase, warm: warm.phase },
    rollback,
    equivalence: verify(trace, options.arm, [cold, warm], tableDigests(db)),
  }
}
