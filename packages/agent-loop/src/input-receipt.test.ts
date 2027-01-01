import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, NoticeId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Fiber, FileSystem } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import type { StartDatabaseWorker } from './database-pool.ts'
import { delayedReply } from './database-reply.fixture.ts'
import { heldReceipt } from './input-receipt.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { commitThreadInput } from './thread-input.ts'
import { readInputReceiptEvents, ThreadStore } from './thread-store.ts'
import { taskInputId } from './worker-input-id.ts'
import { workspaceCatalogTables } from './workspace-catalog.fixture.ts'

const id = ThreadId.make('recipient')
const worker = ThreadId.make('worker')
const inputId = taskInputId(ToolCallId.make('same'))
const runId = RunId.make('original')

const origin = {
  thread: ThreadId.make('sender'),
  request: InputId.make('request'),
  kind: 'Request',
} as const

const queued = {
  _tag: 'InputQueued',
  inputId,
  delivery: 'FollowUp',
  text: 'Review',
  attachments: [],
  mentions: [],
} as const

const accepted = { _tag: 'InputAccepted', inputId, runId } as const
const withdrawn = { _tag: 'InputWithdrawn', inputId } as const

const receipt = (filename: string, threadId = id) =>
  readInputReceiptEvents(filename, threadId, inputId)

const withStore = <A, E>(
  filename: string,
  effect: Effect.Effect<A, E, ThreadStore | Scope.Scope>,
  start?: StartDatabaseWorker,
  mode: 'Durable' | 'Resident' = 'Durable',
) =>
  effect.pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, start, undefined, mode)),
    Effect.scoped,
  )

const scenario = <E>(use: (filename: string) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()

    yield* use(join(directory, 'threads.sqlite'))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('an input retry uses the first queue and settlement, isolated by thread and database', () =>
  scenario((filename) =>
    withStore(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const read = receipt(filename)
        const task = receipt(filename, worker)

        yield* store.append(id, { ...queued, origin })

        const [first] = yield* store.readForRun(id)

        expect((yield* read)[0]).toBe(first)
        expect(yield* task).toEqual([])

        yield* store.append(worker, { _tag: 'RunEnded', runId })

        yield* store.readForRun(worker)

        yield* store.appendBatch(worker, [queued, withdrawn, accepted])

        expect(yield* task).toMatchObject([{ text: 'Review' }, { _tag: 'InputWithdrawn' }])

        const saved = yield* store.readForRun(worker)

        yield* store.appendBatch(id, [
          { ...withdrawn, inputId: InputId.make('other') },
          accepted,
          { ...queued, text: 'Duplicate' },
          withdrawn,
        ])

        expect(yield* read).toMatchObject([
          { sequence: 1, text: 'Review', origin },
          { sequence: 3, _tag: 'InputAccepted', runId: 'original' },
        ])

        const current = yield* store.read(id)
        const other = filename + '.other'

        yield* withStore(
          other,
          Effect.gen(function* () {
            const second = yield* ThreadStore

            yield* second.appendBatch(id, [
              { ...queued, text: 'Different' },
              withdrawn,
              queued,
              accepted,
              { _tag: 'RunEnded', runId },
            ])

            yield* second.read(id)

            expect(yield* receipt(other)).toMatchObject([
              { text: 'Different' },
              { _tag: 'InputWithdrawn' },
            ])
          }),
        )

        const [request, retry, stopped] = yield* Effect.all([read, read, task], {
          concurrency: 'unbounded',
        })

        expect(request[0]).toBe(first)
        expect(retry[1]).toBe(current[2])
        expect(stopped[1]).toBe(saved[2])
        expect(stopped).toMatchObject([{ text: 'Review' }, { _tag: 'InputWithdrawn' }])
      }),
    ),
  ))

test('an answer resumes only at the adjacent end and sees replacements at the same sequence', () =>
  scenario((filename) =>
    withStore(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const read = receipt(filename)
        const toolCallId = ToolCallId.make('where')

        yield* store.appendBatch(id, [
          { _tag: 'QuestionAnswered', runId, toolCallId, inputId, text: 'Here' },
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome: { _tag: 'Completed', content: 'Here' },
          },
        ])

        const events = yield* store.read(id)

        expect((yield* read)[1]).toBe(events[1])

        const notice = { notice: NoticeId.make('hold'), source: worker, text: 'Hold.' }

        for (const event of [
          { _tag: 'ThreadNoticeQueued', ...notice },
          { _tag: 'ThreadNoticeRead', runId, ...notice, sentAt: null },
          {
            _tag: 'BoardReportDelivered',
            objective: ObjectiveId.make('team-1'),
            revision: 3,
            deliveryId: 'report-1',
            text: 'The build passed.',
          },
        ] as const) {
          yield* store.append(id, event)

          expect((yield* read)[1]).toMatchObject({ _tag: 'ToolCallFinished', toolCallId })

          expect(heldReceipt(yield* store.read(id), inputId)).toMatchObject([
            { _tag: 'QuestionAnswered' },
            { _tag: 'ToolCallFinished' },
          ])
        }

        yield* store.append(id, { _tag: 'RunEnded', runId })

        expect(yield* read).toMatchObject([{ _tag: 'QuestionAnswered', text: 'Here' }])

        using db = new Database(filename)

        db.run('DELETE FROM thread_events WHERE sequence >= 3')

        db.run('UPDATE thread_events SET payload = ? WHERE sequence = 1', [JSON.stringify(queued)])

        db.run('UPDATE thread_events SET payload = ? WHERE sequence = 2', [
          JSON.stringify(withdrawn),
        ])

        expect(yield* read).toMatchObject([{ text: 'Review' }, { _tag: 'InputWithdrawn' }])

        yield* store.read(id)

        db.run('DROP TRIGGER history_revision_update')

        db.run('UPDATE thread_events SET payload = ? WHERE sequence = 2', [
          JSON.stringify(accepted),
        ])

        expect(yield* read).toMatchObject([{ text: 'Review' }, { _tag: 'InputAccepted' }])
        expect(yield* read).toMatchObject([{ text: 'Review' }, { _tag: 'InputAccepted' }])

        db.run('DELETE FROM thread_events WHERE sequence = 1')

        db.run('DROP INDEX thread_events_input_receipt')

        expect(yield* readInputReceiptEvents(filename, worker, inputId)).toEqual([])
        expect(yield* read).toEqual([])
      }),
    ),
  ))

test('an expired receipt and a cold checkpoint recover the original input from SQLite', () =>
  scenario((filename) =>
    Effect.gen(function* () {
      const read = receipt(filename)

      const before = yield* withStore(
        filename,
        Effect.gen(function* () {
          const store = yield* ThreadStore
          const database = yield* serverDatabase(filename)

          if (!database) {
            return yield* Effect.die('Missing database')
          }

          yield* store.appendBatch(id, [queued, accepted, { _tag: 'RunEnded', runId }])

          const saved = yield* store.readForRun(id)

          yield* TestClock.adjust('6 minutes')

          const expired = yield* read

          expect(expired[0]).not.toBe(saved[0])
          expect(expired).toMatchObject([{ text: 'Review' }, { _tag: 'InputAccepted' }])

          yield* database.history.watch(id)

          yield* store.readForRun(id)

          yield* store.append(id, {
            _tag: 'HistoryCompacted',
            runId: RunId.make('next'),
            firstKept: 4,
            reason: 'Trigger',
            summary: 'Reviewed',
            dropped: 0,
            excerpts: [],
          })

          expect((yield* database.history.detail(id))?.at(-1)).toMatchObject({
            _tag: 'HistoryCompacted',
          })

          expect((yield* store.readForRun(id)).map(({ sequence }) => sequence)).toEqual([3, 4])

          yield* database.history.checkpoint(database.writer.sql, id)

          expect(
            yield* database.reader`SELECT checkpoint IS NOT NULL AS stored
            FROM thread_history_revisions WHERE thread_id = ${id}`,
          ).toEqual([{ stored: 1 }])

          return yield* read
        }),
      )

      expect(before).toMatchObject([
        { text: 'Review', sequence: 1 },
        { _tag: 'InputAccepted', sequence: 2 },
      ])

      yield* withStore(
        filename,
        Effect.gen(function* () {
          const store = yield* ThreadStore

          expect((yield* store.readForRun(id)).map(({ sequence }) => sequence)).toEqual([3, 4])
          expect(yield* read).toEqual(before)

          expect((yield* store.readForRun(id, inputId)).map(({ sequence }) => sequence)).toEqual([
            1, 2, 3, 4,
          ])
        }),
      )
    }),
  ))

test('a guarded rejection and a rolled back peer never advance a watched receipt', () =>
  scenario((filename) => {
    using seed = new Database(filename)

    seed.exec(`
      ${workspaceCatalogTables}
      CREATE TABLE workspace_settings (name TEXT PRIMARY KEY, value TEXT);
      INSERT INTO threads (id, cwd) VALUES ('sender', '/project'), ('recipient', '/project');
    `)

    return withStore(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const server = yield* serverDatabase(filename)

        if (!server) {
          return yield* Effect.die('Missing database')
        }

        const guard = { coordination: { source: origin.thread, target: id } }
        const read = receipt(filename)
        const task = receipt(filename, worker)
        using db = new Database(filename)

        db.run(`CREATE TRIGGER reject_withdrawal BEFORE INSERT ON thread_events
        WHEN NEW.thread_id = 'worker' AND NEW.sequence = 3
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

        yield* server.history.watch(id)

        yield* store.appendBatch(id, [{ ...queued, origin }], undefined, guard)

        yield* store.append(worker, queued)

        expect(yield* read).toMatchObject([{ _tag: 'InputQueued', origin }])

        yield* store.readForRun(id)

        yield* store.readForRun(worker)

        db.run("INSERT INTO workspace_settings VALUES ('coordination', 'false')")

        expect(yield* store.appendBatch(id, [accepted], undefined, guard)).toEqual([])
        expect(yield* read).toMatchObject([{ _tag: 'InputQueued', origin }])

        db.run("UPDATE workspace_settings SET value = 'true'")

        const fork = Effect.forkChild({ startImmediately: true })

        const pending = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* server.writer.sql.reserve

            const left = yield* fork(store.appendBatch(id, [accepted], undefined, guard))
            const right = yield* fork(Effect.flip(store.appendBatch(worker, [withdrawn, accepted])))

            expect(yield* read).toMatchObject([{ _tag: 'InputQueued' }])
            expect(yield* task).toMatchObject([{ _tag: 'InputQueued' }])

            return { left, right }
          }),
        )

        expect(yield* Fiber.join(pending.left)).toMatchObject([{ sequence: 2 }])
        expect(yield* Fiber.join(pending.right)).toMatchObject({ operation: 'append' })

        const detail = yield* server.history.detail(id)

        expect((yield* store.readForRun(id))[1]).toBe(detail?.[1])
        expect(yield* read).toMatchObject([{ origin }, { _tag: 'InputAccepted' }])
        expect(yield* task).toMatchObject([{ _tag: 'InputQueued' }])

        yield* store.append(worker, withdrawn)

        expect(yield* task).toMatchObject([
          { text: 'Review' },
          { sequence: 2, _tag: 'InputWithdrawn' },
        ])
      }),
    )
  }))

test('a late read cannot replace a newer settled view with its pending input', () =>
  scenario((filename) =>
    Effect.gen(function* () {
      const delay = yield* delayedReply

      yield* withStore(
        filename,
        Effect.gen(function* () {
          const store = yield* ThreadStore

          yield* store.append(worker, queued)

          yield* store.readForRun(worker)

          delay.hold('Query')

          const loading = yield* store.readForRun(worker).pipe(Effect.forkChild)
          const deliver = yield* delay.next

          const current = yield* store
            .append(worker, withdrawn)
            .pipe(Effect.andThen(store.readForRun(worker)), Effect.ensuring(Effect.sync(deliver)))

          expect(yield* Fiber.join(loading)).toMatchObject([{ text: 'Review' }])
          expect(current).toMatchObject([{ text: 'Review' }, { _tag: 'InputWithdrawn' }])
          expect((yield* receipt(filename, worker))[1]).toBe(current[1])
        }),
        delay.start,
      )
    }),
  ))

test('interruption after commit but before acknowledgement cannot duplicate a recovered request', () =>
  scenario((filename) =>
    Effect.gen(function* () {
      const delay = yield* delayedReply

      yield* withStore(
        filename,
        Effect.gen(function* () {
          const store = yield* ThreadStore
          const read = receipt(filename)
          const fork = Effect.forkChild({ startImmediately: true })

          const submit = (text: string) =>
            commitThreadInput(
              store,
              id,
              {
                text,
                inputId,
                delivery: 'FollowUp',
                account: undefined,
                mentions: [],
                attachmentIds: [],
                origin,
              },
              false,
              undefined,
              undefined,
            )

          yield* store.append(id, { _tag: 'RunEnded', runId })

          yield* store.readForRun(id)

          expect(yield* read).toEqual([])

          delay.hold('Append')

          const send = yield* fork(submit('Review'))
          const deliver = yield* delay.next
          const interrupted = yield* fork(Fiber.interrupt(send))

          const retries = yield* Effect.all([read, read], { concurrency: 'unbounded' }).pipe(
            Effect.ensuring(Effect.sync(deliver)),
          )

          yield* Fiber.join(interrupted)

          expect(retries).toMatchObject([
            [{ _tag: 'InputQueued', sequence: 2, origin }],
            [{ _tag: 'InputQueued', sequence: 2, origin }],
          ])

          expect(yield* submit('Review')).toEqual({ inputId, interrupt: false })
          expect(yield* Effect.flip(submit('Replace'))).toMatchObject({ _tag: 'InputIdConflict' })

          expect(yield* store.read(id)).toMatchObject([
            { _tag: 'RunEnded', sequence: 1 },
            { _tag: 'InputQueued', sequence: 2, text: 'Review', origin },
          ])

          using db = new Database(filename, { readonly: true })

          expect(db.query('SELECT sequence FROM thread_events ORDER BY sequence').values()).toEqual(
            [[1], [2]],
          )
        }),
        delay.start,
        'Resident',
      )
    }),
  ))
