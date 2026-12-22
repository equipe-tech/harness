import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { RunId, ToolCallId } from '@harness/contracts/ids'

import { encodeRawOutput, parseRow } from './event-encoding.ts'
import { decodeEventGate, encodeEventGate } from './event-gate.ts'
import { fixtureWorkload } from './event-storage-workload.ts'
import { appendBatch, replay, setupFormat } from './event-storage.ts'

const position = { first: 1, sequence: 1, turn: 1 }

const finished = (id: string, content: string) =>
  ({
    _tag: 'ToolCallFinished',
    runId: RunId.make('r'),
    toolCallId: ToolCallId.make(id),
    outcome: { _tag: 'Completed', content },
  }) as const

const unicode = '\uFEFFação 🌿\u0000\n'.repeat(128)

test('matches the Rust GateLog v1 vector for a native RunEnded event', () => {
  const wire = Buffer.from('01030101010d0d020b010105070107080a01720001a3924640c9b99f', 'hex')
  const event = { _tag: 'RunEnded', runId: 'r' } as const

  expect(encodeEventGate(position, [event], false)).toEqual(wire)
  expect(decodeEventGate(wire, position)).toEqual([event])
})

test('matches results to their own blocks and preserves arbitrary JSON and Unicode', () => {
  const events = [
    finished('one', unicode),
    {
      _tag: 'ToolCallFinished',
      runId: 'r',
      toolCallId: 'two',
      outcome: { _tag: 'Completed', content: { names: ['a', null, true], amount: -2.5 } },
    },
    finished('three', ''),
    finished('four', String.fromCharCode(0xd8_00)),
  ] as const

  const later = { sequence: 128, turn: 127, first: 16_384 }
  const wire = encodeEventGate(later, events, true)

  expect(wire[1]).toBe(7)
  expect(decodeEventGate(wire, later)).toEqual([...events])
  expect(() => decodeEventGate(wire, { ...later, turn: 126 })).toThrow('Unexpected gate position')
  expect(() => decodeEventGate(wire, { ...later, first: 1 })).toThrow('Unexpected first event')

  wire[5] = 0

  expect(() => decodeEventGate(wire, later)).toThrow('Invalid gate checksum')
})

test('preserves the raw UTF-8 control and leaves smaller results inline', () => {
  const event = finished('a', '🌿'.repeat(256))
  const stored = encodeRawOutput(event)

  expect(stored.body).toEqual(Buffer.from(event.outcome.content))

  expect(JSON.parse(stored.payload)).toEqual({
    _tag: 'ToolCallFinished',
    runId: 'r',
    toolCallId: 'a',
    outcome: { _tag: 'Completed' },
  })

  expect(parseRow({ sequence: 1, recordedAt: 12, ...stored }, 'outputs-raw').payload).toEqual(event)
  expect(encodeRawOutput(finished('b', 'x'.repeat(1023))).body).toBeNull()
})

test('rolls back metadata with a failed block and reads a range across commits', async () => {
  using db = new Database(':memory:')

  db.exec(`CREATE TABLE thread_events (
    thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, output_zstd BLOB, PRIMARY KEY(thread_id,sequence)
  ) WITHOUT ROWID`)

  setupFormat(db, 'gate-zstd')

  const [one, two] = fixtureWorkload([
    { turn: 1, events: [finished('first', 'ignored'), finished('second', unicode)] },
    { turn: 1, events: [finished('third', 'visible'), { _tag: 'RunEnded', runId: 'r' }] },
  ])

  if (!one || !two) {
    throw new Error('Missing test batch')
  }

  await appendBatch(db, 'gate-zstd', one)

  db.exec(
    "CREATE TRIGGER stop_insert BEFORE INSERT ON event_blocks BEGIN SELECT RAISE(ABORT, 'full'); END",
  )

  await expect(appendBatch(db, 'gate-zstd', two)).rejects.toThrow('full')

  expect(db.query('SELECT sequence FROM thread_events ORDER BY sequence').values()).toEqual([
    [1],
    [2],
  ])

  db.exec('DROP TRIGGER stop_insert')

  await appendBatch(db, 'gate-zstd', two)

  expect(replay(db, 'gate-zstd', 4, 99).map((row) => row.sequence)).toEqual([4])

  expect(replay(db, 'gate-zstd', 2, 3)).toEqual([
    { sequence: 2, recordedAt: 1_800_000_000_000, payload: finished('second', unicode) },
    { sequence: 3, recordedAt: 1_800_000_000_001, payload: finished('third', 'visible') },
  ])
})
