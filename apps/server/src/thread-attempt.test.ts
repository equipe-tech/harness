import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { serverDatabase, residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, FileSystem, Option } from 'effect'

import { hold, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { setup } from './attachments.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { joinAttempt, runAttempt, savedReceipt, storedThread } from './thread-attempt.ts'
import { makeThreadEnvironment } from './thread-environment.ts'

test('a continuation repairs lost journal coverage before acquiring its claim on a warm runtime', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, fs, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* serverDatabase(database)

        if (!storage) {
          return yield* Effect.die('Missing server database')
        }

        const thread = Option.getOrThrow(yield* storedThread(database, id))

        const environment = yield* makeThreadEnvironment(
          database,
          () => scriptedProvider([]).layer,
          () => undefined,
          { settled: () => undefined, changed: () => undefined, verify: () => Effect.void },
          directory,
        )

        yield* Effect.scoped(environment.runtime(thread))

        yield* storage.writer.sql`DELETE FROM workspace_change_cursor`

        const started = yield* Deferred.make<void, WorkspaceError>()
        const attempt = runAttempt(database, fs, directory)
        const context = yield* environment.runtime(thread)

        const acquire = Effect.gen(function* () {
          expect((yield* storage.workspaceChanges().pipe(Effect.orDie))?.cursor.sequence).toBe(0)

          yield* Deferred.succeed(started, undefined)
        })

        yield* attempt(
          { _tag: 'Continuation', id, claim: { acquire, runId: RunId.make('resume') }, started },
          thread,
        ).pipe(Effect.provideContext(context))

        expect(Deferred.isDoneUnsafe(started)).toBe(true)
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('joins an attempt in flight only when the ordered mentions also match', async () => {
  const attachmentId = AttachmentId.make('a'.repeat(64))
  const inputId = InputId.make('mentioned')

  const request = {
    id: ThreadId.make('thread'),
    inputId,
    text: 'screen.png and screen.png',
    attachmentIds: [attachmentId],
    mentions: [0, 15].map((start) => ({
      start,
      end: start + 10,
      target: { _tag: 'Image' as const, attachmentId },
    })),
  }

  const result = await Effect.gen(function* () {
    const accepted = yield* Deferred.make<InputId, WorkspaceError>()

    yield* Deferred.succeed(accepted, inputId)

    const current = {
      _tag: 'Input' as const,
      request,
      account: undefined,
      mentions: undefined,
      accepted,
    }

    return {
      same: yield* joinAttempt(current, { ...request }),
      reordered: yield* Effect.flip(
        joinAttempt(current, { ...request, mentions: request.mentions.toReversed() }),
      ),
      missing: yield* Effect.flip(joinAttempt(current, { ...request, mentions: [] })),
    }
  }).pipe(Effect.runPromise)

  expect(result.same).toBe(inputId)
  expect(result.reordered.reason).toBe('InvalidInput')
  expect(result.missing.reason).toBe('InvalidInput')
})

test('returns the saved receipt of an identical continuation retry', async () => {
  const id = ThreadId.make('thread')
  const inputId = InputId.make('continue')

  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-receipt-' })
    const database = join(directory, 'threads.sqlite')

    yield* Effect.flatMap(ThreadStore, (store) =>
      store.append(id, {
        _tag: 'InputQueued',
        inputId,
        text: '',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
        continuation: true,
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(database)))

    return {
      retried: yield* savedReceipt(database, { id, inputId, text: '', continuation: true }),
      changed: yield* Effect.flip(savedReceipt(database, { id, inputId, text: 'Continue.' })),
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

  expect(result.retried).toEqual(Option.some({ inputId, resume: 'Queued' }))
  expect(result.changed.reason).toBe('InvalidInput')
})

const queued = {
  _tag: 'InputQueued',
  inputId: InputId.make('lost-receipt'),
  text: 'Resume the review.',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
} as const

const retry = (id: ThreadId) => ({ id, inputId: queued.inputId, text: queued.text })

test('concurrent retries recover one queued input and echo it before the provider finishes', async () => {
  const result = await run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const requests: Array<string> = []

      const { id, store, rpc } = yield* setup(({ threadId }) => {
        requests.push(threadId)

        return hold(entered)
      })

      yield* store.append(id, queued)

      const changed = yield* Effect.flip(rpc.SubmitThreadInput({ ...retry(id), text: 'Changed' }))
      const send = rpc.SubmitThreadInput(retry(id))
      const receipts = yield* Effect.all([send, send], { concurrency: 'unbounded' })
      const detail = yield* rpc.GetThread({ id })
      const history = yield* store.read(id)

      expect(detail.timeline).toMatchObject([
        { _tag: 'Message', role: 'User', inputId: 'lost-receipt', text: 'Resume the review.' },
      ])

      yield* Deferred.await(entered)

      return { changed, receipts, history, requests }
    }),
  )

  expect(result.changed.reason).toBe('InvalidInput')
  expect(result.receipts).toEqual([InputId.make('lost-receipt'), InputId.make('lost-receipt')])
  expect(result.history.map(({ _tag }) => _tag)).toEqual(['InputQueued', 'InputAccepted'])
  expect(result.requests).toHaveLength(1)
})

test('only a recovered queued input restores a removed project, not a receipt replay', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { id, other, waiting, waitingRun, directory, rpc, store } = yield* setup()
      const runId = RunId.make('completed')

      yield* rpc.CancelThreadRun({ id: waiting, runId: waitingRun })

      yield* store.appendBatch(other, [
        queued,
        { _tag: 'InputAccepted', inputId: queued.inputId, runId },
        { _tag: 'RunEnded', runId },
      ])

      yield* store.append(id, queued)

      yield* rpc.RemoveProject({ path: directory })

      yield* rpc.SubmitThreadInput(retry(other))

      const hidden = yield* rpc.ListProjects()

      yield* rpc.SubmitThreadInput(retry(id))

      return { hidden, directory, restored: yield* rpc.ListProjects() }
    }),
  )

  expect(result.hidden).toEqual([])
  expect(result.restored.map(({ path }) => path)).toEqual([result.directory])
})

test('a queued retry reports a blocked recovery without authorizing another account or reopening an archive', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { authority, id, other, store, rpc, threads } = yield* setup()
      const runId = RunId.make('stopped')

      yield* store.append(id, queued)

      const send = rpc.SubmitThreadInput(retry(id))
      const busy = yield* authority.withOwnership(id, () => Effect.flip(send))

      yield* threads.archives.archive(id, 100)

      const archived = yield* Effect.flip(send)

      yield* store.appendBatch(other, [
        queued,
        { _tag: 'ProviderAccountChanged', runId },
        { _tag: 'RunEnded', runId },
      ])

      const account = yield* Effect.flip(rpc.SubmitThreadInput(retry(other)))

      return { busy, archived, account, history: yield* store.read(other) }
    }),
  )

  expect(result.busy.reason).toBe('Busy')
  expect(result.archived.reason).toBe('Archived')
  expect(result.account.reason).toBe('InvalidAccount')

  expect(result.history.map(({ _tag }) => _tag)).toEqual([
    'InputQueued',
    'ProviderAccountChanged',
    'RunEnded',
  ])
})

test('a queued retry stays busy and unaccepted while a question awaits an answer', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { waiting, store, rpc } = yield* setup()

      yield* store.append(waiting, queued)

      const error = yield* Effect.flip(rpc.SubmitThreadInput(retry(waiting)))

      return { error, history: yield* store.read(waiting) }
    }),
  )

  expect(result.error.reason).toBe('Busy')
  expect(result.history.map(({ _tag }) => _tag)).toEqual(['QuestionAsked', 'InputQueued'])
})

test('a queued follow-up survives cancellation of the older run that never accepted it', async () => {
  const history = await run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const { id, store, rpc } = yield* setup(() => hold(entered))
      const runId = RunId.make('older')
      const inputId = InputId.make('original')

      yield* store.appendBatch(id, [
        { ...queued, inputId, text: 'Start the review.' },
        { _tag: 'InputAccepted', inputId, runId },
        { ...queued, delivery: 'FollowUp' },
      ])

      yield* rpc.CancelThreadRun({ id, runId })

      yield* rpc.SubmitThreadInput(retry(id))

      yield* Deferred.await(entered)

      return yield* store.read(id)
    }),
  )

  expect(history.slice(3)).toMatchObject([
    { _tag: 'RunCancelled', runId: 'older' },
    { _tag: 'InputAccepted', inputId: 'lost-receipt' },
  ])
})

test('a retry cannot start withdrawn or cancelled work or deliver directly to a worker', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { id, other, store, rpc, threads } = yield* setup()
      const worker = ThreadId.make('worker')

      yield* threads.prepareWorker(worker, id)

      yield* store.append(worker, queued)

      yield* store.appendBatch(id, [queued, { _tag: 'InputWithdrawn', inputId: queued.inputId }])

      yield* store.append(other, queued)

      yield* rpc.CancelThreadInput({ id: other, inputId: queued.inputId })

      const reject = (thread: ThreadId) => Effect.flip(rpc.SubmitThreadInput(retry(thread)))

      return {
        worker: yield* reject(worker),
        withdrawn: yield* reject(id),
        cancelled: yield* rpc.SubmitThreadInput(retry(other)),
        events: yield* store.read(other),
      }
    }),
  )

  expect(result.worker.reason).toBe('WorkerThread')
  expect(result.withdrawn.reason).toBe('InvalidInput')
  expect(result.cancelled).toBe(InputId.make('lost-receipt'))

  expect(result.events.map(({ _tag }) => _tag)).toEqual([
    'InputQueued',
    'InputAccepted',
    'RunCancelled',
  ])
})
