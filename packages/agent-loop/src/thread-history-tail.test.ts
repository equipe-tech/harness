import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { makeThreadHistoryCache } from './thread-history-cache.ts'
import { memory, seeded, thread } from './thread-history.fixture.ts'

const savedReply = (content: string) =>
  JSON.stringify({
    _tag: 'ToolCallFinished',
    runId: 'run',
    toolCallId: 'read',
    nested: { cellId: 'cell', line: 1 },
    outcome: { _tag: 'Completed', content },
  })

test('a follower reuses the validated watched reply and extends it with a later commit', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql, 7000)
    const text = 'x'.repeat(32_768)

    yield* cache.watch(thread)

    yield* cache.readForRun(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
      ('held', 2, ${savedReply(text)}, 2)`

    const watched = yield* cache.detail(thread)

    yield* cache.detail(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
      ('held', 3, '{"_tag":"RunEnded","runId":"later"}', 3)`

    yield* cache.detail(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
      ('held', 4, '{"_tag":"RunEnded","runId":"last"}', 4)`

    const events = yield* cache.readForFollow(thread, 1)

    expect(events.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4])
    expect(events[1]).toBe(watched?.[1])
    expect(events[1]).toMatchObject({ outcome: { content: text } })
    expect(events[2]).toMatchObject({ runId: 'later' })
    expect(events[3]).toMatchObject({ runId: 'last' })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a watched tail survives neither a same-sequence rewrite nor a lost revision trigger', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql)

    yield* cache.watch(thread)

    yield* cache.readForRun(thread)

    const extend = (sequence: number) =>
      sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
        VALUES ('held', ${sequence}, '{"_tag":"RunEnded","runId":"old"}', 2)`

    yield* extend(2)

    expect((yield* cache.detail(thread))?.at(-1)).toMatchObject({ runId: 'old' })

    yield* sql`UPDATE thread_events SET payload = '{"_tag":"RunEnded","runId":"new"}' WHERE sequence = 2`

    expect((yield* cache.readForRun(thread)).at(-1)).toMatchObject({ runId: 'new' })

    yield* extend(3)

    expect((yield* cache.detail(thread))?.at(-1)).toMatchObject({ runId: 'old' })

    yield* sql`DROP TRIGGER history_revision_delete`

    yield* sql`DELETE FROM thread_events WHERE sequence = 2`

    expect((yield* cache.readForRun(thread)).map(({ sequence }) => sequence)).toEqual([1, 3])
    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a rolled back load cannot supply a different event at the next committed sequence', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql)

    yield* cache.readForRun(thread)

    const insert = (runId: string) =>
      sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
        ('held', 2, json_object('_tag', 'RunEnded', 'runId', ${runId}), 2)`

    const rolledBack = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* insert('temporary')

          expect((yield* cache.readForRun(thread))[1]).toMatchObject({ runId: 'temporary' })

          return yield* Effect.fail('rollback')
        }),
      )
      .pipe(Effect.flip)

    expect(rolledBack).toBe('rollback')

    yield* insert('committed')

    expect((yield* cache.readForRun(thread))[1]).toMatchObject({ runId: 'committed' })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a retained nested reply survives tail reads and a revision replaces its complete text', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql, 7000)

    const text = 'x'.repeat(32_768) + '\r\n\u0000📘\ud857'

    yield* sql`UPDATE thread_events SET payload = ${savedReply(text)} WHERE thread_id = 'held'`

    const [first] = yield* cache.readForRun(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 2, '{"_tag":"RunEnded","runId":"run"}', 2)`

    const next = yield* cache.readForFollow(thread, 1)

    expect(next[0]).toBe(first)
    expect(next[1]).toMatchObject({ _tag: 'RunEnded', sequence: 2 })
    expect((yield* cache.peek(thread))?.[0]).toBe(first)

    if (first?._tag !== 'ToolCallFinished' || first.outcome._tag !== 'Completed') {
      throw new Error('Expected the saved reply.')
    }

    expect(first.outcome.content).toBe(text)
    expect(JSON.stringify(first.outcome)).toBe(JSON.stringify({ _tag: 'Completed', content: text }))

    yield* sql`UPDATE thread_events SET payload = ${savedReply('changed')} WHERE sequence = 1`

    expect(yield* cache.peek(thread)).toBeUndefined()
    expect((yield* cache.read(thread))[0]).toMatchObject({ outcome: { content: 'changed' } })
    expect(first.outcome.content).toBe(text)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))
