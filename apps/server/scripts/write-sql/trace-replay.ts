import type { Database } from 'bun:sqlite'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { checkpoint, openStorage } from '../event-storage.ts'
import { makeInsertCheck } from './insert-attempts.ts'
import { makeMeasures } from './measures.ts'
import { observeDatabase } from './observed-database.ts'
import type { Record, WatchStatements } from './observed-database.ts'
import { probeRollbacks } from './rollback-probe.ts'
import { applyArm, armSchemas, readCensus } from './thread-event-schema.ts'
import type { Arm } from './thread-event-schema.ts'
import { describeWorkload, splitPhases } from './trace-phases.ts'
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

const cookieOffset = 40

const recordedCookie = (start: Uint8Array) =>
  new DataView(start.buffer, start.byteOffset, start.byteLength).getUint32(cookieOffset)

const restoreCookie = (path: string, start: Uint8Array) => {
  const end = cookieOffset + Uint32Array.BYTES_PER_ELEMENT

  Bun.mmap(path).set(start.subarray(cookieOffset, end), cookieOffset)
}

const createDatabase = async (path: string, start: Uint8Array, arm: Arm) => {
  await FileSystem.FileSystem.use((fs) =>
    fs.writeFile(path, start, { flag: 'wx', mode: 0o600 }),
  ).pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)

  const db = openStorage(path, false)

  try {
    applyArm(db, arm)

    db.run(`PRAGMA user_version = ${String(pragma(db, 'user_version'))}`)

    checkpoint(db)
  } finally {
    db.close()
  }

  restoreCookie(path, start)
}

const openReplay = (path: string, start: Uint8Array, options: ReplayOptions) => {
  const db = openStorage(path, false)

  if (pragma(db, 'schema_version') !== recordedCookie(start)) {
    throw new Error('The replay did not keep the recorded schema version')
  }

  db.run('PRAGMA busy_timeout = 5000')

  if (options.synchronous !== 'default') {
    db.run(`PRAGMA synchronous = ${options.synchronous}`)
  }

  return db
}

type InsertCheck = ReturnType<typeof makeInsertCheck>

const replayAppend = async (
  db: Database,
  { group, outcomes }: Extract<TraceStep, { readonly _tag: 'Append' }>,
  inserts: InsertCheck | undefined,
  watch: WatchStatements,
  record: Record,
) => {
  watch(inserts && { record, attempted: inserts.attempted })

  const results = await appendGroup(db, group.map(appendWrite), record)

  watch(undefined)

  inserts?.verify(group, results)

  return Bun.deepEquals(results.map(appendOutcome), outcomes)
}

const replayPhase = async (
  db: Database,
  steps: ReadonlyArray<TraceStep>,
  inserts: InsertCheck | undefined,
  watch: WatchStatements,
  settle: ReturnType<typeof observeWal>,
) => {
  const { record, summary } = makeMeasures()
  let outcomesDiffer = 0
  let statementsDiffer = 0
  let frames = 0

  for (const step of steps) {
    if (step._tag === 'Append') {
      if (!(await replayAppend(db, step, inserts, watch, record))) {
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
    phase: {
      measures: summary(),
      inserts: inserts?.totals() ?? null,
      wal_frames: settle === undefined ? null : frames,
    },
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

  const lossy = !armSchemas[arm].triggers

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

export const replayTrace = async (trace: WriterTrace, path: string, options: ReplayOptions) => {
  const steps = splitPhases(trace.steps, trace.manifest.arguments)
  const workload = { cold: describeWorkload(steps.cold), warm: describeWorkload(steps.warm) }

  await createDatabase(path, trace.start, options.arm)

  using db = openReplay(path, trace.start, options)

  const { counts } = readCensus(db)
  const layout = { pages: pragma(db, 'page_count'), free_pages: pragma(db, 'freelist_count') }
  const settle = observeWal(db, path, options.checkpoint)
  const watch = observeDatabase(db, armSchemas[options.arm].hints)

  const checkInserts = () => (options.probe === 'statements' ? makeInsertCheck() : undefined)

  Bun.gc(true)

  const cold = await replayPhase(db, steps.cold, checkInserts(), watch, settle)

  const warm = await replayPhase(db, steps.warm, checkInserts(), watch, settle)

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
