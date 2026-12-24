import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { pendingInput } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('cached-thread')
const runId = RunId.make('run-1')
const inputId = InputId.make('input-1')

const assistantText = (text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response-1'),
  item: { _tag: 'AssistantText', text },
})

const label = (event: ThreadEvent) =>
  event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText'
    ? `${event.sequence}:${event.item.text}`
    : `${event.sequence}:${event._tag}`

const readLabels = Effect.gen(function* () {
  const store = yield* ThreadStore

  return (yield* store.read(thread)).map(label)
})

const withServerStore = <A, E>(filename: string, effect: Effect.Effect<A, E, ThreadStore>) =>
  effect.pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

const externalWrites = (filename: string) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    using external = new Database(filename)

    yield* store.appendBatch(thread, [
      {
        _tag: 'InputQueued',
        inputId,
        text: 'Start',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      },
      { _tag: 'InputAccepted', inputId, runId },
      assistantText('first'),
    ])

    const cold = yield* readLabels

    yield* store.append(thread, assistantText('second'))

    const appended = yield* readLabels

    external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
      JSON.stringify(assistantText('edited')),
      thread,
    ])

    const updated = yield* readLabels

    external.run(
      `INSERT OR REPLACE INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?1, 4, ?2,
        (SELECT recorded_at FROM thread_events WHERE thread_id = ?1 AND sequence = 4))`,
      [thread, JSON.stringify(assistantText('replaced'))],
    )

    const replaced = yield* readLabels

    const truncate = () =>
      external.run('DELETE FROM thread_events WHERE thread_id = ? AND sequence = 4', [thread])

    const appendRunEnd = () =>
      external.run(
        'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, 4, ?, 1)',
        [thread, JSON.stringify({ _tag: 'RunEnded', runId })],
      )

    truncate()

    appendRunEnd()

    const rewritten = yield* readLabels

    truncate()

    const deleted = yield* readLabels

    appendRunEnd()

    const extended = yield* readLabels

    const replaceAcceptance = (event: ThreadEventData) => {
      external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 2', [
        JSON.stringify(event),
        thread,
      ])

      return Effect.map(store.read(thread), (events) =>
        pendingInput(events).map((input) => input.inputId),
      )
    }

    const withdrawn = yield* replaceAcceptance({ _tag: 'RunCancelled', runId })
    const accepted = yield* replaceAcceptance({ _tag: 'InputAccepted', inputId, runId })

    const rewrite = (text: string) =>
      external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
        JSON.stringify(assistantText(text)),
        thread,
      ])

    external.run('DROP TRIGGER history_revision_update')

    rewrite('drifted')

    const drifted = yield* readLabels

    rewrite('drifted again')

    const uncovered = yield* readLabels

    return {
      cold,
      appended,
      updated,
      replaced,
      rewritten,
      deleted,
      extended,
      pending: { withdrawn, accepted },
      drifted,
      uncovered,
    }
  })

const upgradedDatabase = (filename: string) =>
  Effect.gen(function* () {
    const before = yield* readLabels
    const server = yield* serverDatabase(filename)
    const reused = server && (yield* server.history.peek(thread))?.map(label)

    using external = new Database(filename)

    external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 3', [
      JSON.stringify(assistantText('upgraded')),
      thread,
    ])

    const after = yield* readLabels

    external.run('DELETE FROM thread_events WHERE thread_id = ? AND sequence = 2', [thread])

    const gap = yield* readLabels

    external.run(
      'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, 2, ?, 1)',
      [thread, JSON.stringify({ _tag: 'InputAccepted', inputId, runId })],
    )

    return { before, reused, after, gap, filled: yield* readLabels }
  })

const restorePreviousRelease = (filename: string) => {
  using external = new Database(filename)

  external.run('PRAGMA busy_timeout = 5000')

  for (const { name } of external
    .query<{ readonly name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'history_revision_*'",
    )
    .all()) {
    external.run(`DROP TRIGGER ${name}`)
  }

  external.run('DROP TABLE thread_history_revisions')

  external.run(
    'UPDATE workspace_change_cursor SET schema_cookie = (SELECT schema_version FROM pragma_schema_version)',
  )
}

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-history-cache-' })
  const filename = join(directory, 'threads.sqlite')
  const writes = yield* Effect.scoped(withServerStore(filename, externalWrites(filename)))

  restorePreviousRelease(filename)

  const upgrade = yield* Effect.scoped(withServerStore(filename, upgradedDatabase(filename)))

  return { writes, upgrade }
}).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds'))

let result: Effect.Success<typeof scenario>

beforeAll(async () => {
  result = await Effect.runPromise(scenario)
})

test('a cached history returns appends from the store and from another connection', () => {
  expect(result.writes.cold).toEqual(['1:InputQueued', '2:InputAccepted', '3:first'])

  expect(result.writes.appended).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:first',
    '4:second',
  ])

  expect(result.writes.extended).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:edited',
    '4:RunEnded',
  ])
})

test('an external update, replacement, deletion, or rewritten tail reaches the next read', () => {
  expect(result.writes.updated).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:edited',
    '4:second',
  ])

  expect(result.writes.replaced).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:edited',
    '4:replaced',
  ])

  expect(result.writes.rewritten).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:edited',
    '4:RunEnded',
  ])

  expect(result.writes.deleted).toEqual(['1:InputQueued', '2:InputAccepted', '3:edited'])
})

test('a projection of a reloaded history follows an external rewrite of an earlier event', () => {
  expect(result.writes.pending).toEqual({ withdrawn: [inputId], accepted: [] })
})

test('a history reloads after the schema loses a revision trigger and stays uncached', () => {
  expect(result.writes.drifted).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:drifted',
    '4:RunEnded',
  ])

  expect(result.writes.uncovered).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:drifted again',
    '4:RunEnded',
  ])
})

test('a database from the previous release gets history revisions before the first cached read', () => {
  expect(result.upgrade.before).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:drifted again',
    '4:RunEnded',
  ])

  expect(result.upgrade.reused).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:drifted again',
    '4:RunEnded',
  ])

  expect(result.upgrade.after).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:upgraded',
    '4:RunEnded',
  ])
})

test('filling a gap behind a cached tail makes the inserted event visible', () => {
  expect(result.upgrade.gap).toEqual(['1:InputQueued', '3:upgraded', '4:RunEnded'])

  expect(result.upgrade.filled).toEqual([
    '1:InputQueued',
    '2:InputAccepted',
    '3:upgraded',
    '4:RunEnded',
  ])
})

test('continues reading saved events when a live store loses its revision table', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    yield* withServerStore(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const server = yield* serverDatabase(filename)

        if (server === undefined) {
          return yield* Effect.die('Missing server database')
        }

        yield* store.append(thread, assistantText('before'))

        expect(yield* readLabels).toEqual(['1:before'])

        expect((yield* server.history.peek(thread))?.map(label)).toEqual(['1:before'])

        restorePreviousRelease(filename)

        using external = new Database(filename)

        external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ?', [
          JSON.stringify(assistantText('after')),
          thread,
        ])

        expect(yield* server.history.peek(thread)).toBeUndefined()
        expect(yield* readLabels).toEqual(['1:after'])
        expect(yield* server.history.peek(thread)).toBeUndefined()
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('a run reuses only a contiguous committed suffix and still sees external appends and edits', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const cursors: Array<unknown> = []

    const trace: Statement.Transformer = (statement) => {
      const [text, params] = statement.compile()

      if (text.includes('CASE WHEN sequence >')) {
        cursors.push(params[0])
      }

      return Effect.succeed(statement)
    }

    yield* withServerStore(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        using external = new Database(filename)

        const insert = (sequence: number, text: string) =>
          external.run(
            'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, 1)',
            [thread, sequence, JSON.stringify(assistantText(text))],
          )

        const read = store.readForRun(thread).pipe(
          Effect.map((events) => events.map(label)),
          Effect.provideService(Statement.CurrentTransformer, trace),
        )

        yield* store.append(thread, assistantText('first'))

        yield* store.readForRun(thread)

        const item = { _tag: 'AssistantText' as const, text: 'local' }

        yield* store.appendBatch(thread, [
          { _tag: 'ItemCompleted', runId, responseId: ResponseId.make('second'), item },
          assistantText('next'),
        ])

        item.text = 'changed by caller'

        insert(4, 'external')

        expect(yield* read).toEqual(['1:first', '2:local', '3:next', '4:external'])
        expect(cursors).toEqual([3])

        insert(5, 'between')

        yield* store.append(thread, assistantText('last'))

        expect((yield* read).slice(-2)).toEqual(['5:between', '6:last'])
        expect(cursors).toEqual([3, 4])

        yield* store.append(thread, assistantText('superseded'))

        external.run('UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 7', [
          JSON.stringify(assistantText('newer')),
          thread,
        ])

        expect((yield* read).at(-1)).toBe('7:newer')

        yield* store.append(thread, assistantText('x'.repeat(8192)))

        expect((yield* read).at(-1)?.length).toBe(8194)
        expect(cursors.at(-1)).toBe(7)
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
