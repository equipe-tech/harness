import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { imageAttachment } from './attachment.fixture.ts'
import { recordPlans, threadScans } from './event-scan.test-utils.ts'
import { openEventDatabase } from './event-schema.ts'
import { eventWriter } from './event-writer.ts'
import { readIndexEvents, readLogPositions, readSavedLog } from './saved-thread-log.ts'

const id = ThreadId.make('delivery')

const run = <A, E>(check: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  openEventDatabase(':memory:').pipe(
    Effect.flatMap(({ sql }) => check(sql)),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test.each([
  ['too many rows', 16_385, 1],
  ['too many bytes', 4096, 8192],
] as const)('rejects a selection with %s before decoding its payloads', (_, count, size) =>
  run((sql) =>
    Effect.gen(function* () {
      yield* sql`WITH RECURSIVE series(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM series WHERE n < ${count}
      ) INSERT INTO thread_events (thread_id, sequence, payload)
        SELECT ${id}, n, ${JSON.stringify({ _tag: 'InputQueued', text: 'x'.repeat(size) })} FROM series`

      const result = yield* Effect.result(readSavedLog(sql, id, { source: 'user' }))

      expect(result).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'ToolFailure',
          message: 'Log exceeds the read budget. Narrow from, through or source.',
        },
      })
    }),
  ),
)

const queued = (input: string): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId: InputId.make(input),
  text: input,
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
})

const steps = (name: string) => {
  const runId = RunId.make(name)
  const call = ToolCallId.make('call')
  const cell = CellId.make(`${name}-cell`)

  const item = (value: Extract<ThreadEventData, { _tag: 'ItemCompleted' }>['item']) =>
    ({
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make(`${name}-response`),
      item: value,
    }) satisfies ThreadEventData

  const finished = (toolCallId: ToolCallId) =>
    ({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'done' },
    }) satisfies ThreadEventData

  return {
    accepted: { _tag: 'InputAccepted', inputId: InputId.make(name), runId },
    text: item({ _tag: 'AssistantText', text: name }),
    exec: item({ _tag: 'ToolCall', toolCallId: call, name: 'exec', arguments: 'code' }),
    started: { _tag: 'CellStarted', runId, cellId: cell, toolCallId: call },
    recall: {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: ToolCallId.make('nested'),
      nested: { cellId: cell, line: 1, name: 'recall', arguments: {} },
    },
    finished: finished(call),
    image: {
      ...finished(call),
      cellDelivery: { cellId: cell, status: 'Collected', images: [imageAttachment] },
    },
    wait: (target: string) =>
      item({
        _tag: 'ToolCall',
        toolCallId: ToolCallId.make('wait'),
        name: 'wait',
        arguments: { cell_id: `${target}-cell` },
      }),
    waited: finished(ToolCallId.make('wait')),
    ended: { _tag: 'RunEnded', runId },
  } as const satisfies Record<string, ThreadEventData | ((target: string) => ThreadEventData)>
}

const first = steps('first')
const legacy = steps('legacy')
const last = steps('last')

const history: ReadonlyArray<ThreadEventData> = [
  queued('first'),
  queued('last'),
  first.accepted,
  first.exec,
  first.started,
  first.recall,
  first.finished,
  first.text,
  first.ended,
  legacy.exec,
  legacy.started,
  legacy.recall,
  legacy.finished,
  legacy.ended,
  last.accepted,
  last.exec,
  last.started,
  last.recall,
  last.image,
  last.wait('last'),
  last.waited,
  last.text,
  last.wait('first'),
  last.waited,
  last.ended,
]

const sequences = Effect.map((events: ReadonlyArray<{ readonly sequence: number }>) =>
  events.map(({ sequence }) => sequence),
)

test('reads calls from the start of their run and records from their own index', () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* Effect.forEach(history, (event) => eventWriter(sql)(id, event), { discard: true })

      const { transformer, plans } = recordPlans()

      const read = <E>(events: Effect.Effect<ReadonlyArray<{ readonly sequence: number }>, E>) =>
        Effect.gen(function* () {
          const found = yield* sequences(
            events.pipe(Effect.provideService(Statement.CurrentTransformer, transformer)),
          )

          return { found, plan: yield* plans(sql) }
        })

      const image = yield* read(readLogPositions(sql, id, [19]))

      expect(image.found).toEqual([16, 17, 18, 19])
      expect(threadScans(image.plan)).toEqual([])

      const page = yield* read(readIndexEvents(sql, id, 17, 21, false))

      expect(page.found).toEqual([16, 17, 18, 19, 20, 21])
      expect(threadScans(page.plan)).toEqual([])

      const delayed = yield* read(readIndexEvents(sql, id, 14, 17, false))

      expect(delayed.found).toEqual([2, 15, 16, 17])
      expect(threadScans(delayed.plan)).toEqual([])

      const user = yield* read(readSavedLog(sql, id, { source: 'user' }))

      expect(user.found).toEqual([1, 2, 3, 15])
      expect(user.plan.join('\n')).toContain('USING INDEX thread_events_input_receipt')

      const assistant = yield* read(readSavedLog(sql, id, { source: 'assistant' }))

      expect(assistant.found).toEqual([8, 22])
      expect(assistant.plan.join('\n')).toContain('thread_events_assistant_text')
    }),
  ))

test('finds the calls of a run without a recorded start and of a cell from an earlier run', () =>
  run((sql) =>
    Effect.gen(function* () {
      yield* Effect.forEach(history, (event) => eventWriter(sql)(id, event), { discard: true })

      expect(yield* sequences(readSavedLog(sql, id, { from: 13, through: 13 }))).toEqual([
        10, 11, 12, 13,
      ])

      expect(yield* sequences(readSavedLog(sql, id, { from: 24, through: 24 }))).toEqual([
        6, 18, 20, 23, 24,
      ])
    }),
  ))

test('finds the calls before the first input that a run recorded as accepted', () =>
  run((sql) =>
    Effect.gen(function* () {
      const events: ReadonlyArray<ThreadEventData> = [
        queued('first'),
        first.accepted,
        first.ended,
        legacy.exec,
        legacy.started,
        legacy.recall,
        queued('legacy'),
        legacy.accepted,
        legacy.finished,
      ]

      yield* Effect.forEach(events, (event) => eventWriter(sql)(id, event), { discard: true })

      expect(yield* sequences(readSavedLog(sql, id, { from: 9, through: 9 }))).toEqual([4, 5, 6, 9])
    }),
  ))
