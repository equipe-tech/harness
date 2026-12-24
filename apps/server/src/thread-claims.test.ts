import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { serverDatabase } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Exit, Fiber, Result, Scope, Stream } from 'effect'
import type { FileSystem } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { executionActivity } from './execution-count.ts'
import { makeOwnerTurns } from './owner-turns.ts'
import { answer } from './quota-resume.fixture.ts'
import { pollUntil } from './scenario.test-utils.ts'
import { admissions, finished, serveThreads, wiredProject } from './thread-admission.fixture.ts'
import { makeThreadClaims } from './thread-claims.ts'

const first = InputId.make('first')
const second = InputId.make('second')
const start = Effect.forkChild({ startImmediately: true })
const unopened = Effect.die('Reopened an open thread')

const claimableProject = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  program: (
    project: Parameters<Parameters<typeof wiredProject>[0]>[0] &
      Effect.Success<ReturnType<typeof serveThreads>> & {
        readonly locks: string
        readonly lockIsFree: () => boolean
        readonly server: Scope.Closeable
        readonly store: ThreadStore['Service']
      },
  ) => Effect.Effect<A, E, ThreadStore | FileSystem.FileSystem | Scope.Scope>,
) =>
  wiredProject((project) =>
    Effect.gen(function* () {
      const { database, directory, id } = project
      const server = yield* Scope.fork(yield* Effect.scope)
      const served = yield* serveThreads(database, provider).pipe(Scope.provide(server))
      const store = yield* ThreadStore

      yield* store.appendBatch(id, finished(first, 'First'))

      yield* withThreadLock(database, id, Effect.void)

      const locks = join(directory, 'thread-locks')
      const [lock] = readdirSync(locks)

      if (lock === undefined) {
        return yield* Effect.die('Missing thread lock')
      }

      const lockIsFree = () => {
        using holder = new Database(join(locks, lock), { create: false, readwrite: true })

        try {
          holder.run('BEGIN IMMEDIATE')

          return true
        } catch {
          return false
        }
      }

      return yield* program({ ...project, ...served, locks, lockIsFree, server, store })
    }),
  )

test('a reply on a free thread reads once, under the lock that its run keeps', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ execution, id, idle, lockIsFree, wire }) =>
    Effect.gen(function* () {
      const posted: Array<readonly [tag: string, free: boolean]> = []

      wire.before = ({ message }) => {
        posted.push([message._tag, lockIsFree()])
      }

      const submitted = yield* execution.submitReply(
        { id, inputId: second, text: 'Second' },
        unopened,
      )

      yield* idle

      const appended = posted.findIndex(([tag]) => tag === 'Append')

      expect(submitted).toEqual({ inputId: second, started: true })
      expect(posted[0]).toEqual(['ThreadAdmission', false])
      expect(posted.filter(([tag]) => tag === 'ThreadAdmission')).toHaveLength(1)
      expect(posted[appended]).toEqual(['Append', false])

      yield* pollUntil(Effect.sync(lockIsFree), (free) => free)
    }),
  )
})

test.each([
  { exit: 'a replay', input: first, text: 'First', answered: 'started: false' },
  { exit: 'a changed text', input: first, text: 'Other', answered: 'InvalidInput' },
  {
    exit: 'a worker thread',
    input: second,
    text: 'Second',
    answered: 'WorkerThread',
    change: "UPDATE threads SET coordinator = 'coordinator'",
    repair: 'UPDATE threads SET coordinator = NULL',
  },
  {
    exit: 'an unreadable thread',
    input: second,
    text: 'Second',
    answered: 'Unavailable',
    change: "UPDATE threads SET account = ''",
    repair: 'UPDATE threads SET account = NULL',
  },
  {
    exit: 'an unavailable model',
    input: second,
    text: 'Second',
    answered: 'InvalidSettings',
    change: "UPDATE threads SET model = 'gone'",
    repair: "UPDATE threads SET model = 'stub'",
  },
])('$exit frees the thread for the next reply', ({ input, text, answered, change, repair }) => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ execution, external, id, idle, lockIsFree }) =>
    Effect.gen(function* () {
      if (change !== undefined) {
        external.run(change)
      }

      const reply = yield* execution
        .submitReply({ id, inputId: input, text }, unopened)
        .pipe(Effect.result)

      expect(
        Result.match(reply, {
          onSuccess: ({ started }) => `started: ${started}`,
          onFailure: ({ reason }) => reason,
        }),
      ).toBe(answered)

      yield* pollUntil(Effect.sync(lockIsFree), (free) => free)

      if (repair !== undefined) {
        external.run(repair)
      }

      const next = InputId.make('next')

      expect(
        yield* execution.submitReply({ id, inputId: next, text: 'Next' }, unopened),
      ).toMatchObject({ inputId: next, started: true })

      yield* idle

      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('a replayed reply starts no attempt and tells no watcher', () => {
  const provider = scriptedProvider([])

  return claimableProject(provider, ({ database, execution, id }) =>
    Effect.gen(function* () {
      const storage = yield* serverDatabase(database).pipe(
        Effect.filterOrFail((db) => db !== undefined),
      )

      const changes = yield* execution.changes.subscribe(id)
      const { revision } = executionActivity(storage)

      yield* execution.submitReply({ id, inputId: first, text: 'First' }, unopened)

      execution.changes.publish(id, 'Branch')

      expect(yield* changes.take).toEqual(new Set(['Branch']))
      expect(executionActivity(storage).revision).toBe(revision)
      expect(yield* execution.activeRuns).toBe(0)
    }),
  )
})

test('an archived thread is reopened after its lock is free', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ execution, external, id, idle, lockIsFree, wire }) =>
    Effect.gen(function* () {
      const opened: Array<boolean> = []

      wire.before = admissions(1, () => external.run('UPDATE threads SET archived_at = 1'))

      const reopen = Effect.sync(() => {
        opened.push(lockIsFree())

        external.run('UPDATE threads SET archived_at = NULL')
      })

      expect(
        yield* execution.submitReply({ id, inputId: second, text: 'Second' }, reopen),
      ).toMatchObject({ started: true })

      yield* idle

      expect(opened).toEqual([true])
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('a client that leaves during the read frees the thread and submits nothing', () => {
  const provider = scriptedProvider([])

  return claimableProject(provider, ({ execution, id, lockIsFree, store, wire }) =>
    Effect.gen(function* () {
      const reading = wire.holdNext('ThreadAdmission')

      const reply = yield* start(
        execution.submitReply({ id, inputId: second, text: 'Second' }, unopened),
      )

      yield* Deferred.await(reading)

      expect(lockIsFree()).toBe(false)

      const leaving = yield* start(Fiber.interrupt(reply))

      wire.release()

      yield* Fiber.join(leaving)

      expect(lockIsFree()).toBe(true)
      expect(yield* store.read(id)).toHaveLength(3)
    }),
  )
})

test('a client that leaves before the first commit does not stop its accepted run', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ execution, id, idle, lockIsFree, store, wire }) =>
    Effect.gen(function* () {
      const appending = wire.holdNext('Append')

      const reply = yield* start(
        execution.submitReply({ id, inputId: second, text: 'Second' }, unopened),
      )

      yield* Deferred.await(appending)

      yield* Fiber.interrupt(reply)

      wire.release()

      yield* idle

      expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'RunEnded' })

      yield* pollUntil(Effect.sync(lockIsFree), (free) => free)
    }),
  )
})

test('a server that closes during the read cannot keep the lock of an attempt it never starts', () => {
  const provider = scriptedProvider([])

  return claimableProject(provider, ({ execution, id, lockIsFree, server, store, wire }) =>
    Effect.gen(function* () {
      const reading = wire.holdNext('ThreadAdmission')

      yield* start(execution.submitReply({ id, inputId: second, text: 'Second' }, unopened))

      yield* Deferred.await(reading)

      yield* Scope.close(server, Exit.void)

      wire.release()

      yield* pollUntil(Effect.sync(lockIsFree), (free) => free)

      expect(yield* store.read(id)).toHaveLength(3)
    }),
  )
})

test('an attempt that starts during the read runs, and the reply answers as it did before', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ database, execution, id, idle, wire }) =>
    Effect.gen(function* () {
      const storage = yield* serverDatabase(database).pipe(
        Effect.filterOrFail((db) => db !== undefined),
      )

      const reading = wire.holdNext('ThreadAdmission')
      const other = InputId.make('other')

      const reply = yield* execution
        .submitReply({ id, inputId: second, text: 'Second' }, unopened)
        .pipe(Effect.flip, start)

      yield* Deferred.await(reading)

      const running = yield* start(execution.submit({ id, inputId: other, text: 'Other' }))

      yield* storage.reader`SELECT 1`

      wire.release()

      expect((yield* Fiber.join(reply)).reason).toBe('Busy')
      expect(yield* Fiber.join(running)).toBe(other)

      yield* idle

      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('a reply that finds its own input already starting gives up its turn and joins it', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ database, execution, id, idle, store, wire }) =>
    Effect.gen(function* () {
      const storage = yield* serverDatabase(database).pipe(
        Effect.filterOrFail((db) => db !== undefined),
      )

      const reading = wire.holdNext('ThreadAdmission')
      const request = { id, inputId: second, text: 'Second' }
      const reply = yield* start(execution.submitReply(request, unopened))

      yield* Deferred.await(reading)

      const running = yield* start(execution.submit(request))

      yield* storage.reader`SELECT 1`

      wire.release()

      expect(yield* Fiber.join(reply)).toMatchObject({ inputId: second, started: false })
      expect(yield* Fiber.join(running)).toBe(second)

      yield* idle

      expect(yield* store.read(id)).toHaveLength(8)
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test.each([
  { reply: 'a replay', input: first, text: 'First', expected: 'Locked' },
  { reply: 'an accepted reply', input: second, text: 'Second', expected: 'Busy' },
])(
  'another lock request in the server waits for the decision of $reply',
  ({ input, text, expected }) =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () => Stream.unwrap(Effect.as(Deferred.await(release), answer())),
      ])

      yield* Effect.promise(() =>
        claimableProject(provider, ({ database, execution, id, idle, wire }) =>
          Effect.gen(function* () {
            const ready = wire.holdNext('ThreadAdmission')

            const reply = yield* start(
              execution.submitReply({ id, inputId: input, text }, unopened),
            )

            yield* Deferred.await(ready)

            const contender = yield* withThreadLock(database, id, Effect.succeed('Locked')).pipe(
              Effect.catchTag('ThreadLockError', ({ reason }) => Effect.succeed(reason)),
              start,
            )

            expect(contender.pollUnsafe()).toBeUndefined()

            wire.release()

            expect(yield* Fiber.join(contender)).toBe(expected)

            yield* Deferred.succeed(release, undefined)

            yield* Fiber.join(reply)

            yield* idle
          }),
        ),
      )
    }).pipe(Effect.runPromise),
)

test('a reply to a missing thread leaves no lock file', () => {
  const provider = scriptedProvider([])

  return claimableProject(provider, ({ execution, locks }) =>
    Effect.gen(function* () {
      const before = readdirSync(locks)

      const refused = yield* execution
        .submitReply({ id: ThreadId.make('missing'), inputId: second, text: 'Second' }, unopened)
        .pipe(Effect.flip)

      expect(refused.reason).toBe('NotFound')
      expect(readdirSync(locks)).toEqual(before)
    }),
  )
})

test('a reply that waits for a busy reader leaves the thread lock free', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ database, execution, id, idle, lockIsFree }) =>
    Effect.gen(function* () {
      const storage = yield* serverDatabase(database).pipe(
        Effect.filterOrFail((db) => db !== undefined),
      )

      const reply = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* storage.reader.reserve

          yield* storage.reader.reserve

          const waiting = yield* start(
            execution.submitReply({ id, inputId: second, text: 'Second' }, unopened),
          )

          expect(waiting.pollUnsafe()).toBeUndefined()
          expect(lockIsFree()).toBe(true)

          return waiting
        }),
      )

      expect(yield* Fiber.join(reply)).toMatchObject({ inputId: second, started: true })

      yield* idle
    }),
  )
})

test('settings and receipts that commit before the claimed read decide the reply', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ execution, external, id, idle, store, wire }) =>
    Effect.gen(function* () {
      const other = InputId.make('other')

      wire.before = admissions(1, () => {
        const insert = external.query(
          'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, 0)',
        )

        for (const [index, event] of finished(other, 'Other').entries()) {
          insert.run(id, 4 + index, JSON.stringify(event))
        }

        external.run("UPDATE threads SET system_prompt = 'Changed prompt.'")
      })

      expect(
        yield* execution.submitReply({ id, inputId: other, text: 'Other' }, unopened),
      ).toMatchObject({ inputId: other, started: false })

      expect(yield* store.read(id)).toHaveLength(6)

      yield* execution.submitReply({ id, inputId: second, text: 'Second' }, unopened)

      yield* idle

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).systemPrompt).toStartWith('Changed prompt.')
    }),
  )
})

test('a schema replaced before the claimed read is repaired under two later reads', () => {
  const provider = scriptedProvider([answer])

  return claimableProject(provider, ({ execution, external, id, idle, wire }) =>
    Effect.gen(function* () {
      const tamper = admissions(1, () => external.run('DROP TRIGGER history_revision_update'))
      const present: Array<unknown> = []

      wire.before = (posted) => {
        tamper(posted)

        if (posted.message._tag === 'Append') {
          present.push(
            external
              .query("SELECT 1 FROM sqlite_schema WHERE name = 'history_revision_update'")
              .get(),
          )
        }
      }

      expect(
        yield* execution.submitReply({ id, inputId: second, text: 'Second' }, unopened),
      ).toEqual({ inputId: second, started: true })

      yield* idle

      expect(present[0]).not.toBeNull()
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('a second release leaves the lock and the turn of the next owner alone', () =>
  Effect.gen(function* () {
    const turns = makeOwnerTurns()
    let locked = false

    const claim = makeThreadClaims({
      storage: { readerIdle: Effect.succeed(true) },
      turns,
      locks: {
        claim: () => {
          locked = true

          return {
            decide: () => undefined,
            release: () => {
              locked = false

              return true
            },
          }
        },
      },
      hasAttempt: () => false,
    })

    const thread = ThreadId.make('claimed')
    const ended = yield* claim(thread)

    ended?.release()

    const next = yield* claim(thread)

    ended?.release()

    expect(next).toBeDefined()
    expect(locked).toBe(true)
    expect(turns.take(thread)).toBeUndefined()
  }).pipe(Effect.runPromise))

test('a thread with an attempt is not claimed and its lock is not touched', () =>
  Effect.gen(function* () {
    const requested: Array<ThreadId> = []

    const claim = makeThreadClaims({
      storage: { readerIdle: Effect.succeed(true) },
      turns: makeOwnerTurns(),
      locks: {
        claim: (id) => {
          requested.push(id)

          return undefined
        },
      },
      hasAttempt: () => true,
    })

    expect(yield* claim(ThreadId.make('running'))).toBeUndefined()
    expect(requested).toEqual([])
  }).pipe(Effect.runPromise))

test.each([
  {
    change: 'its directory became a file',
    apply: (cwd: string) => {
      rmSync(cwd, { recursive: true })

      writeFileSync(cwd, '')
    },
    move: false,
    expected: 'InvalidSettings',
  },
  {
    change: 'it moved to another directory and the old one is gone',
    apply: (cwd: string) => renameSync(cwd, `${cwd}-moved`),
    move: true,
    expected: 'started',
  },
])('a later reply on a thread checks its directory again after $change', (scenario) => {
  const provider = scriptedProvider([answer, answer])
  const { apply, move, expected } = scenario

  return claimableProject(provider, ({ cwd, execution, external, id, idle, lockIsFree }) =>
    Effect.gen(function* () {
      yield* execution.submitReply({ id, inputId: second, text: 'Second' }, unopened)

      yield* idle

      yield* pollUntil(Effect.sync(lockIsFree), (free) => free)

      apply(cwd)

      if (move) {
        external.query('UPDATE threads SET cwd = ?').run(`${cwd}-moved`)
      }

      const reply = yield* execution
        .submitReply({ id, inputId: InputId.make('third'), text: 'Third' }, unopened)
        .pipe(
          Effect.match({
            onSuccess: ({ started }) => (started ? 'started' : 'replayed'),
            onFailure: ({ reason }) => reason,
          }),
        )

      expect(reply).toBe(expected)
    }),
  )
})
