import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { serverDatabase } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { trackThreadRun, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  answer,
  inputId as limitedInput,
  runId as limitedRun,
  schedule,
} from './quota-resume.fixture.ts'
import { pollUntil } from './scenario.test-utils.ts'
import {
  admissions,
  finished,
  queued,
  serveThreads,
  wiredProject,
} from './thread-admission.fixture.ts'
import type { Posted } from './thread-admission.fixture.ts'

const first = InputId.make('first')
const second = InputId.make('second')

const savedTitle = (external: Database) =>
  pollUntil(
    Effect.sync(() => external.query('SELECT title FROM threads').values()[0]?.[0]),
    (title) => title !== null,
  )

test('a reply on an open listed thread takes one read and leaves the writer to its events', () =>
  wiredProject(({ database, id, wire }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([answer, answer])
      const { threads, execution, idle } = yield* serveThreads(database, provider, { quota: true })
      const reopened = Effect.die('Reopened an open thread')
      const titles: Array<unknown> = []

      const recordTitle = ({ message }: Posted) => {
        if (message._tag === 'Query' && message.params[0] === id && message.params[1] === id) {
          titles.push(message.params.slice(2))
        }
      }

      wire.before = recordTitle

      yield* execution.submitReply({ id, inputId: first, text: 'First' }, reopened)

      yield* idle

      yield* pollUntil(
        Effect.isSuccess(withThreadLock(database, id, Effect.void)),
        (released) => released,
      )

      const writes: Array<string> = []
      const reads: Array<string> = []

      wire.before = (posted) => {
        const { role, message } = posted

        recordTitle(posted)

        if (role === 'writer') {
          writes.push(message._tag)
        } else if (writes.length === 0) {
          reads.push(message._tag)
        }
      }

      yield* execution.submitReply({ id, inputId: second, text: 'Second' }, reopened)

      yield* threads.restoreThreadProject(id)

      yield* idle

      expect(reads[0]).toBe('ThreadAdmission')
      expect(reads.slice(1).every((tag) => tag === 'Query')).toBe(true)
      expect(new Set(writes)).toEqual(new Set(['Append']))
      expect(titles).toEqual([[2]])
      expect(provider.requests).toHaveLength(2)
    }),
  ))

test('an archive that commits before the locked read refuses the submission without events', () =>
  wiredProject(({ database, id, wire }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([])
      const { execution } = yield* serveThreads(database, provider)

      wire.before = admissions(2, (external) => external.run('UPDATE threads SET archived_at = 1'))

      const refused = yield* execution
        .submitReply({ id, inputId: first, text: 'Late' }, Effect.void)
        .pipe(Effect.flip)

      expect(refused.reason).toBe('Archived')
      expect(yield* ThreadStore.use((store) => store.read(id))).toEqual([])
    }),
  ))

test.each([
  { state: 'an archived thread with the input still queued', reason: 'Archived' },
  { state: 'a worker thread that already finished the input', reason: 'WorkerThread' },
  { state: 'a missing thread', reason: 'NotFound' },
])('a reply on $state is refused without reopening it', ({ reason }) =>
  wiredProject(({ database, id, external }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([])
      const { execution } = yield* serveThreads(database, provider)
      const store = yield* ThreadStore

      if (reason === 'Archived') {
        yield* store.append(id, queued(first, 'First'))

        external.run('UPDATE threads SET archived_at = 1')
      } else if (reason === 'WorkerThread') {
        yield* store.appendBatch(id, finished(first, 'First'))

        external.run("UPDATE threads SET coordinator = 'coordinator'")
      } else {
        external.run('DELETE FROM threads')
      }

      const before = yield* store.read(id)

      const refused = yield* execution
        .submitReply({ id, inputId: first, text: 'First' }, Effect.die('Reopened the thread'))
        .pipe(Effect.flip)

      expect(refused.reason).toBe(reason)
      expect(yield* store.read(id)).toEqual(before)
    }),
  ),
)

test('settings that commit before the locked read apply to the submission', () =>
  wiredProject(({ database, id, wire }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([answer])
      const { execution, idle } = yield* serveThreads(database, provider)

      wire.before = admissions(2, (external) =>
        external.run("UPDATE threads SET system_prompt = 'Changed prompt.'"),
      )

      yield* execution.submit({ id, inputId: first, text: 'Start' })

      yield* idle

      expect(provider.requestAt(0).systemPrompt).toStartWith('Changed prompt.')
    }),
  ))

test('an input that another process finished before the locked read is replayed, not run', () =>
  wiredProject(({ database, id, wire }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([])
      const { execution, idle } = yield* serveThreads(database, provider)
      const store = yield* ThreadStore

      yield* store.appendBatch(id, finished(first, 'First'))

      yield* store.readForRun(id, second)

      wire.before = admissions(2, (external) => {
        const insert = external.query(
          'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, 0)',
        )

        for (const [index, event] of finished(second, 'Second').entries()) {
          insert.run(id, 4 + index, JSON.stringify(event))
        }
      })

      expect(yield* execution.submit({ id, inputId: second, text: 'Second' })).toBe(second)

      yield* idle

      expect(yield* store.read(id)).toHaveLength(6)
      expect(provider.requests).toHaveLength(0)
    }),
  ))

test.each([
  { at: 1, change: 'DROP TRIGGER history_revision_update' },
  { at: 2, change: 'DROP TRIGGER history_revision_update' },
  { at: 1, change: 'DELETE FROM workspace_change_cursor' },
  { at: 2, change: 'DELETE FROM workspace_change_cursor' },
])('read $at repairs the schema before the first event after "$change"', ({ at, change }) =>
  wiredProject(({ database, id, wire }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([answer])
      const { execution, idle } = yield* serveThreads(database, provider)
      const tamper = admissions(at, (external) => external.run(change))
      const repaired: Array<unknown> = []

      wire.before = (posted) => {
        tamper(posted)

        if (posted.message._tag === 'Append') {
          repaired.push(
            posted.external
              .query(
                `SELECT (SELECT count(*) FROM workspace_change_cursor) AS cursors, count(*) AS triggers
                 FROM sqlite_schema WHERE name = 'history_revision_update'`,
              )
              .get(),
          )
        }
      }

      yield* execution.submit({ id, inputId: first, text: 'Start' })

      yield* idle

      expect(repaired[0]).toEqual({ cursors: 1, triggers: 1 })
      expect(provider.requests).toHaveLength(1)
    }),
  ),
)

test('an input withdrawn after the locked read is refused even when the commit is not retained', () =>
  wiredProject(({ database, id, external }) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const ended = yield* Deferred.make<void>()

      const track: typeof trackThreadRun = (filename, threadId, work) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(trackThreadRun(filename, threadId, work)),
          Effect.ensuring(Deferred.succeed(ended, undefined)),
        )

      const provider = scriptedProvider([])
      const { execution } = yield* serveThreads(database, provider, { track })
      const store = yield* ThreadStore

      yield* store.append(id, queued(first, 'First'))

      yield* store.readForRun(id, second)

      yield* Effect.forEach(Array.from({ length: 64 }), (_, index) => {
        const other = ThreadId.make(`retained-${index}`)

        return store
          .append(other, queued(first, 'Other'))
          .pipe(
            Effect.andThen(store.readForRun(other, second)),
            Effect.andThen(store.append(other, queued(second, 'Other'))),
          )
      })

      const retry = yield* execution
        .submit({ id, inputId: first, text: 'First' })
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(entered)

      yield* execution.cancelInput(id, first)

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(retry)

      yield* Deferred.await(ended)

      expect(
        external
          .query(
            "SELECT json_extract(payload, '$._tag') AS tag FROM thread_events WHERE thread_id = ?",
          )
          .values(id),
      ).toEqual([['InputQueued'], ['InputAccepted'], ['RunCancelled']])

      expect(provider.requests).toHaveLength(0)
    }),
  ))

const pausedAtLimit = [
  queued(limitedInput, 'Work'),
  { _tag: 'InputAccepted', inputId: limitedInput, runId: limitedRun },
  { _tag: 'ProviderAccountBound', account: 'work', runId: limitedRun },
  { _tag: 'RunPaused', runId: limitedRun, reason: 'UsageLimitReached', message: 'Limited.' },
] as const

const pause = { runId: limitedRun, stopSequence: 4, change: schedule }

test('a schedule saved by an earlier server holds a submission on a warm database', () =>
  wiredProject(({ database, id }) =>
    Effect.gen(function* () {
      const provider = scriptedProvider([])
      const store = yield* ThreadStore

      yield* store.appendBatch(id, pausedAtLimit)

      yield* Effect.scoped(
        Effect.flatMap(serveThreads(database, provider, { quota: true }), ({ execution }) =>
          execution.setQuotaResume({ ...pause, id }),
        ),
      )

      const { execution } = yield* serveThreads(database, provider, { quota: true })

      yield* execution.submit({ id, inputId: second, text: 'Later' })

      expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'InputQueued', inputId: second })
      expect(provider.requests).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ))

test('a schedule that commits between the locked read and the hold check still holds', () =>
  wiredProject(({ database, id, wire, external }) =>
    Effect.gen(function* () {
      const saving = yield* Deferred.make<void>()

      const committed = Effect.sync(() => external.run('COMMIT'))

      const track: typeof trackThreadRun = (filename, threadId, work) =>
        Effect.andThen(committed, trackThreadRun(filename, threadId, work))

      const provider = scriptedProvider([])
      const { execution } = yield* serveThreads(database, provider, { quota: true, track })
      const store = yield* ThreadStore

      yield* store.appendBatch(id, pausedAtLimit)

      wire.before = ({ message }) => {
        if (
          message._tag === 'Query' &&
          String(message.text).includes('INSERT INTO thread_quota_resumes')
        ) {
          external.run('BEGIN IMMEDIATE')

          Deferred.doneUnsafe(saving, Effect.void)
        }
      }

      const scheduled = yield* execution
        .setQuotaResume({ ...pause, id })
        .pipe(Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(saving)

      yield* execution.submit({ id, inputId: second, text: 'Later' })

      yield* Fiber.join(scheduled)

      expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'InputQueued', inputId: second })
      expect(provider.requests).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ))

test('a queued title lookup and project restore fall back to the writer when readers refuse', () =>
  wiredProject(({ database, id, external }) =>
    Effect.gen(function* () {
      const { threads } = yield* serveThreads(database, scriptedProvider([]))
      const store = yield* ThreadStore

      const storage = yield* serverDatabase(database).pipe(
        Effect.filterOrFail((db) => db !== undefined),
      )

      yield* store.appendBatch(id, finished(first, 'Fix the form.'))

      external.run('INSERT INTO projects (path, removed_at) SELECT cwd, 1 FROM threads')

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* storage.reader.reserve

          yield* storage.reader.reserve

          yield* Effect.replicateEffect(
            Effect.scoped(storage.reader.reserve).pipe(
              Effect.forkChild({ startImmediately: true }),
            ),
            64,
          )

          expect(yield* threads.organization.firstTitleInput(id, 2)).toMatchObject({
            text: 'Fix the form.',
          })

          yield* threads.restoreThreadProject(id)
        }),
      )

      expect(external.query('SELECT removed_at FROM projects').values()).toEqual([[null]])
    }),
  ))

test('a project removed after both reads returns with the accepted submission', () =>
  wiredProject(({ database, id, wire, external }) =>
    Effect.gen(function* () {
      const { threads, execution, idle } = yield* serveThreads(database, scriptedProvider([answer]))
      let removed = false

      wire.before = ({ message }) => {
        if (message._tag === 'Append' && !removed) {
          removed = true

          external.run('INSERT INTO projects (path, removed_at) SELECT cwd, 1 FROM threads')
        }
      }

      yield* execution.submit({ id, inputId: first, text: 'Start' })

      yield* threads.restoreThreadProject(id)

      yield* idle

      expect(external.query('SELECT removed_at FROM projects').values()).toEqual([[null]])
    }),
  ))

test('a failed title suggestion is not asked again by a retry or a later input', () =>
  wiredProject(({ database, id, external }) =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const unavailable = new ProviderError({ reason: 'TransportFailed', message: 'Cut.' })
      const provider = scriptedProvider([() => Stream.fail(unavailable), answer, answer])

      const { execution, idle } = yield* serveThreads(database, provider, {
        suggest: (_project, { text }) =>
          Effect.sync(() => (asked.push(text) === 1 ? null : 'Unexpected title')),
      })

      yield* execution.submit({ id, inputId: first, text: 'Fix the form.' })

      yield* idle

      yield* execution.submit({ id, inputId: second, text: 'Then test it.' })

      yield* idle

      expect(asked).toEqual(['Fix the form.'])
      expect(provider.requests).toHaveLength(3)
      expect(external.query('SELECT title FROM threads').values()).toEqual([[null]])
    }),
  ))

test('names a thread by its first accepted input even after a withdrawn one', () =>
  wiredProject(({ database, id, external }) =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const provider = scriptedProvider([answer, answer])

      const { execution, idle } = yield* serveThreads(database, provider, {
        suggest: (_project, { text }) =>
          Effect.sync(() => {
            asked.push(text)

            return 'Late title'
          }),
      })

      const store = yield* ThreadStore

      yield* store.appendBatch(id, [
        queued(first, 'Withdrawn'),
        { _tag: 'InputWithdrawn', inputId: first },
      ])

      yield* execution.submit({ id, inputId: second, text: 'Fix the form.' })

      yield* idle

      expect(yield* savedTitle(external)).toBe('Late title')
      expect(asked).toEqual(['Fix the form.'])
    }),
  ))
