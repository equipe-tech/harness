import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'

import { observeDatabase } from './observed-database.ts'
import { probeRollbacks } from './rollback-probe.ts'
import type { TraceStep } from './writer-trace.ts'

const events = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    _tag: 'ToolCallStarted' as const,
    runId: RunId.make('run'),
    toolCallId: ToolCallId.make(`call-${index}`),
  }))

const group = (
  members: ReadonlyArray<{
    readonly thread: string
    readonly count: number
    readonly saved: boolean
  }>,
): TraceStep => ({
  _tag: 'Append',
  group: members.map(({ thread, count }) => ({
    threadId: ThreadId.make(thread),
    events: events(count),
    recordedAt: 1,
  })),
  outcomes: members.map(({ count, saved }) =>
    saved
      ? {
          _tag: 'Committed',
          receipts: Array.from({ length: count }, (_, index) => ({
            sequence: ThreadSequence.make(index + 1),
            recordedAt: 1,
          })),
        }
      : { _tag: 'Rejected' },
  ),
})

const database = () => {
  const db = new Database(':memory:')

  db.run(`CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT,
    recorded_at INTEGER, output_zstd BLOB, CHECK (thread_id <> 'refused'))`)

  return db
}

const probe = (db: Database, step: TraceStep) =>
  probeRollbacks(db, observeDatabase(db, true), [step], 1)

test('a refused member does not move the injected failure of the next members', async () => {
  using db = database()

  const { members, measures } = await probe(
    db,
    group([
      { thread: 'refused', count: 3, saved: false },
      { thread: 'long', count: 3, saved: true },
      { thread: 'short', count: 1, saved: true },
    ]),
  )

  expect([members, measures.insert?.count, measures.rollback_to?.count]).toEqual([2, 4, 2])

  expect(db.query('SELECT count(*) FROM thread_events').values()).toEqual([[0]])
})

test('a committed member with a waits guard is not repeated', async () => {
  using db = database()

  const step = group([
    { thread: 'guarded', count: 2, saved: true },
    { thread: 'long', count: 3, saved: true },
    { thread: 'short', count: 1, saved: true },
  ])

  const guarded: TraceStep =
    step._tag === 'Append'
      ? {
          ...step,
          group: step.group.map((write) =>
            write.threadId === 'guarded'
              ? { ...write, unless: { threadId: write.threadId, waits: [2] } }
              : write,
          ),
        }
      : step

  expect(await probe(db, guarded)).toMatchObject({ groups: 1, members: 2, events: 4 })
})

test('a member that fails on its own cannot count as an injected rollback', async () => {
  using db = database()

  await expect(
    probe(
      db,
      group([
        { thread: 'refused', count: 1, saved: true },
        { thread: 'short', count: 1, saved: true },
      ]),
    ),
  ).rejects.toThrow('did not reach its own failure for refused')
})
