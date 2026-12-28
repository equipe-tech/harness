import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, Fiber } from 'effect'
import { Statement } from 'effect/sql'

import { appendEvents } from './database-worker-append.ts'
import { modelContext } from './model-context.ts'
import { scenario } from './resident-history.fixture.ts'
import { residentDatabaseWorkers } from './thread-database.ts'
import { recoverCells, recoveryEvents } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('committed-eq')
const run1 = RunId.make('run-1')
const run2 = RunId.make('run-2')
const cell1 = CellId.make('cell-1')
const cell2 = CellId.make('cell-2')
const cell3 = CellId.make('cell-3')
const resp1 = ResponseId.make('resp-1')
const resp2 = ResponseId.make('resp-2')
const in1 = InputId.make('in-1')
const in2 = InputId.make('in-2')
const tc1 = ToolCallId.make('tc-1')
const tc2 = ToolCallId.make('tc-2')
const tc3 = ToolCallId.make('tc-3')
const tcNested = ToolCallId.make('tc-nested')

const mediumContent = 'Compressed-Tool-Output-Line-'.repeat(120)
const largeNestedContent = 'Large-Nested-Cell-Output-'.repeat(600)

const withoutSql = Effect.provideService(Statement.CurrentTransformer, () =>
  Effect.die('Expected resident read without SQL'),
)

test('resident committed rows match cold SQLite reload and restart recovery across compression, cells and JSON edge cases', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      yield* store.append(thread, { _tag: 'RunEnded', runId: RunId.make('seed') })

      yield* store.readForRun(thread)

      const withTransient = {
        _tag: 'InputQueued' as const,
        inputId: in1,
        text: 'Inspect',
        delivery: 'FollowUp' as const,
        attachments: [],
        mentions: [],
        transient: true,
      }

      yield* store.appendBatch(thread, [
        withTransient,
        { _tag: 'InputAccepted', inputId: in1, runId: run1 },
      ])

      yield* store.append(thread, {
        _tag: 'ItemCompleted',
        runId: run1,
        responseId: resp1,
        item: {
          _tag: 'ToolCall',
          toolCallId: tc1,
          name: 'exec',
          arguments: { code: '1', zero: -0, nested: [1, -0] },
        },
      })

      yield* store.startCell(thread, {
        _tag: 'CellStarted',
        runId: run1,
        cellId: cell1,
        toolCallId: tc1,
      })

      yield* store.append(thread, {
        _tag: 'ToolCallStarted',
        runId: run1,
        toolCallId: tcNested,
        nested: { cellId: cell1, line: 1, name: 'read', arguments: { path: 'a.txt' } },
      })

      yield* store.append(thread, {
        _tag: 'ToolCallFinished',
        runId: run1,
        toolCallId: tcNested,
        nested: { cellId: cell1, line: 1 },
        outcome: { _tag: 'Completed', content: largeNestedContent },
      })

      yield* store.commitCell(
        thread,
        {
          _tag: 'CellEnded',
          runId: run1,
          cellId: cell1,
          status: 'Completed',
          checkpoint: 'a'.repeat(64),
        },
        [['k1', JSON.stringify({ value: 42 })]],
        new SharedArrayBuffer(4),
      )

      yield* store.append(thread, {
        _tag: 'ToolCallFinished',
        runId: run1,
        toolCallId: tc1,
        cellDelivery: { cellId: cell1, status: 'Collected' },
        outcome: { _tag: 'Completed', content: mediumContent },
      })

      yield* store.startCell(thread, {
        _tag: 'CellStarted',
        runId: run1,
        cellId: cell2,
        toolCallId: tc2,
      })

      yield* store.append(thread, { _tag: 'RunCancelled', runId: run1 })

      yield* store.commitCell(
        thread,
        {
          _tag: 'CellEnded',
          runId: run1,
          cellId: cell2,
          status: 'Completed',
          checkpoint: 'b'.repeat(64),
        },
        [['k2', JSON.stringify('discarded')]],
        new SharedArrayBuffer(4),
      )

      yield* store.appendBatch(thread, [
        {
          _tag: 'InputQueued',
          inputId: in2,
          text: 'Run 2',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId: in2, runId: run2 },
        {
          _tag: 'ItemCompleted',
          runId: run2,
          responseId: resp2,
          item: { _tag: 'ToolCall', toolCallId: tc3, name: 'exec', arguments: { code: '2' } },
        },
      ])

      yield* store.startCell(thread, {
        _tag: 'CellStarted',
        runId: run2,
        cellId: cell3,
        toolCallId: tc3,
      })

      const resident = yield* store.readForRun(thread).pipe(withoutSql)

      const reloaded = yield* Effect.gen(function* () {
        const reopened = yield* ThreadStore

        return yield* reopened.read(thread)
      }).pipe(
        Effect.provide(ThreadStore.sqlite(database.filename)),
        Effect.provide(residentDatabaseWorkers(database.filename)),
        Effect.scoped,
      )

      expect(resident).toEqual(reloaded)
      expect(resident[1]).not.toHaveProperty('transient')
      expect(resident[3]?._tag).toBe('ItemCompleted')

      const itemEvent = resident[3]

      expect(
        itemEvent?._tag === 'ItemCompleted' &&
          itemEvent.item._tag === 'ToolCall' &&
          typeof itemEvent.item.arguments === 'object' &&
          itemEvent.item.arguments !== null &&
          'zero' in itemEvent.item.arguments &&
          Object.is(itemEvent.item.arguments.zero, 0),
      ).toBe(true)

      expect(resident[11]).toMatchObject({ _tag: 'CellEnded', status: 'Interrupted' })
      expect(resident[11]).not.toHaveProperty('checkpoint')
      expect(modelContext(resident)).toEqual(modelContext(reloaded))
      expect(recoveryEvents(resident)).toEqual(recoveryEvents(reloaded))
      expect(recoverCells(resident)).toEqual(recoverCells(reloaded))
    }),
  ))

test('a canonical append replies with character counts and compressed output instead of saved rows', async () => {
  using db = new Database(':memory:')

  db.run(
    'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, output_zstd BLOB)',
  )

  const ended = { _tag: 'RunEnded' as const, runId: RunId.make('run') }

  const excess = { ...ended, transient: true }

  const finished = {
    _tag: 'ToolCallFinished' as const,
    runId: RunId.make('run'),
    toolCallId: ToolCallId.make('call'),
    outcome: { _tag: 'Completed' as const, content: 'a'.repeat(4096) },
  }

  const write = { threadId: thread, recordedAt: 1, returnRows: true }

  const [canonical, changed] = await appendEvents(
    db,
    [
      { ...write, events: [ended, finished] },
      { ...write, events: [excess] },
    ],
    async (connection) => {
      connection.run('BEGIN')
    },
  )

  expect(canonical).toEqual({
    _tag: 'Committed',
    receipts: [
      { sequence: ThreadSequence.make(1), recordedAt: 1 },
      { sequence: ThreadSequence.make(2), recordedAt: 1 },
    ],
    committed: [{ characters: 33 }, { characters: 4201, output_zstd: expect.any(Uint8Array) }],
  })

  expect(changed).toMatchObject({
    rows: [{ sequence: 3, payload: '{"_tag":"RunEnded","runId":"run"}', output_zstd: null }],
  })

  expect(changed).not.toHaveProperty('committed')
})

test('a caller edit before the reply arrives does not change the committed resident history', () =>
  scenario((store, database, delay) =>
    Effect.gen(function* () {
      yield* store.append(thread, { _tag: 'RunEnded', runId: RunId.make('seed') })

      yield* store.readForRun(thread)

      const request = {
        _tag: 'InputQueued' as const,
        inputId: in1,
        text: 'committed',
        delivery: 'FollowUp' as const,
        attachments: [],
        mentions: [],
      }

      delay.hold('Append')

      const saving = yield* Effect.forkChild(store.append(thread, request), {
        startImmediately: true,
      })

      const release = yield* delay.next

      request.text = 'edited'

      release()

      yield* Fiber.join(saving)

      const resident = yield* store.readForRun(thread).pipe(withoutSql)

      const [saved] = yield* database.reader<{
        readonly payload: string
      }>`SELECT payload FROM thread_events WHERE thread_id = ${thread} AND sequence = 2`

      expect(resident[1]).toMatchObject({ text: 'committed' })
      expect(JSON.parse(saved?.payload ?? '')).toMatchObject({ text: 'committed' })
    }),
  ))
