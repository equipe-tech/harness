import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { readReferencedEvent, recallEvents } from '@harness/agent-loop/thread-recall'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { Effect } from 'effect'

import { decision, readyReport } from './board-report.fixture.ts'
import { pendingBoardReports } from './board-reports.ts'
import { run } from './scenario.test-utils.ts'

const report = 'Privatereport'
const digest = 'bb647d461150157228120ca9559ea41fa8d7a1255df36667fd37e416ccf030ab'
const all = () => Effect.succeed('all' as const)
const files = () => []

test('the stored review binds the exact decision without recording either private field', () =>
  run(
    Effect.gen(function* () {
      const { source, store, sql, call, review, reopen, database } = yield* readyReport
      const args = { report, generation: 1, assessment: 'Privateassessment', revision: 4 }

      const item = yield* ThreadStore.use((writer) => writer.append(source, call(args))).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(residentDatabaseWorkers(database)),
      )

      expect(item).toMatchObject({ item: { arguments: { digest } } })
      expect((yield* store.read(source)).at(-1)).toEqual(item)
      expect(yield* Effect.flip(review('Another answer'))).toMatchObject({ reason: 'InvalidInput' })

      const restarted = yield* reopen()

      yield* review(report, restarted)

      yield* review(report)

      expect(yield* Effect.flip(review('Another answer'))).toMatchObject({ reason: 'Conflict' })

      expect(yield* sql`SELECT assessment,text FROM board_reports`.values).toEqual([
        ['Privateassessment', report],
      ])

      const events = yield* sql`SELECT payload FROM thread_events WHERE thread_id=${source}`

      expect(JSON.stringify(events)).not.toContain('Private')
      expect(JSON.stringify(yield* store.searchLog(source, {}, files, all))).not.toContain(digest)
    }),
  ))

test.each([
  { kind: 'excess fields', args: { ...decision(report), extra: 'Privateextra' } },
  { kind: 'a supplied digest', args: { digest } },
])('review calls with $kind cannot supply a saved proof or expose their arguments', ({ args }) =>
  run(
    Effect.gen(function* () {
      const { store, source, review, call, sql } = yield* readyReport

      const { sequence } = yield* store.append(source, call(args))

      expect(yield* Effect.flip(review(report))).toMatchObject({ reason: 'InvalidInput' })

      expect(
        yield* sql`SELECT json_extract(payload,'$.item.arguments') FROM thread_events
          WHERE thread_id=${source} AND sequence=${sequence}`.values,
      ).toEqual([['{}']])
    }),
  ),
)

test('legacy failed reviews expose the outcome but no arguments in local or shared recall', () =>
  run(
    Effect.gen(function* () {
      const { store, source, sql, call } = yield* readyReport
      const old = call(decision(report))

      const item = yield* store.append(source, old)

      yield* sql`UPDATE thread_events SET payload=${JSON.stringify(old)}
        WHERE thread_id=${source} AND sequence=${item.sequence}`

      const { sequence } = yield* store.append(source, {
        _tag: 'ToolCallFinished',
        runId: old.runId,
        toolCallId: old.item.toolCallId,
        outcome: { _tag: 'Failed', message: 'Not ready' },
      })

      const shared = yield* store.readLog(source, { from: sequence, through: sequence }, all)
      const local = yield* store.read(source)
      const direct = yield* Effect.fromResult(readReferencedEvent(shared, sequence))

      expect(direct).toContain('Not ready')
      expect(direct).not.toContain('Private')
      expect(JSON.stringify(shared)).not.toContain('Private')
      expect(yield* Effect.fromResult(recallEvents(local, { sequence }))).not.toContain('Private')

      const query = { search: report }

      expect((yield* store.searchLog(source, query, files, all)).events).toEqual([])
      expect((yield* store.searchLog(source, query, files)).events).toEqual([])

      expect(JSON.stringify(yield* store.searchLog(source, {}, files, all))).not.toContain(
        'Private',
      )
    }),
  ))

const deletion = Effect.gen(function* () {
  const team = yield* readyReport
  const { source, seal, sql, store, reopen } = team
  const { catalog, deliver } = yield* seal(report)
  const { deletions } = catalog

  const remove = Effect.gen(function* () {
    yield* deletions.reserveDeparture(source)

    yield* deletions.remove(source, yield* deletions.snapshot(source), null)

    yield* reopen()

    yield* deliver

    expect(yield* store.read(source)).toEqual([])

    expect(yield* sql`SELECT reviewer,sealed_revision FROM board_reviewers`.values).toEqual([
      [null, 4],
    ])

    expect(yield* sql`SELECT * FROM board_report_receipts`).toEqual([])
    expect(yield* sql`SELECT * FROM board_reports`).toEqual([])
  })

  return { ...team, deliver, remove }
})

test('permanent reviewer deletion removes the delivered payload and receipt but not the seal', () =>
  run(
    Effect.gen(function* () {
      const { deliver, remove, source, sql, store } = yield* deletion

      yield* deliver

      expect(yield* sql`SELECT recipient FROM board_report_receipts`.values).toEqual([[source]])
      expect((yield* store.searchLog(source, { search: report }, files, all)).events).toEqual([])

      yield* remove
    }),
  ))

test('departure holds a pending report until permanent deletion of the former reviewer', () =>
  run(
    Effect.gen(function* () {
      const { source, policy, project, remove, sql, reopen } = yield* deletion

      yield* policy.group({ action: 'remove', project, threads: [source] })

      yield* reopen()

      expect(yield* pendingBoardReports(sql)).toEqual([])
      expect(yield* sql`SELECT reviewer FROM board_reviewers`.values).toEqual([[null]])
      expect(yield* sql`SELECT text FROM board_reports`.values).toEqual([[report]])

      yield* remove
    }),
  ))
