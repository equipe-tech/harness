import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Fiber } from 'effect'

import { openEventDatabase } from './event-schema.ts'
import { ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'
import { AdmittedSchema } from './thread-admission.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { readInputReceiptEvents, ThreadStore } from './thread-store.ts'
import { seedCatalog } from './workspace-change-journal.fixture.ts'

const id = ThreadId.make('admitted')
const inputId = InputId.make('quoted "input"')
const later = InputId.make('later')
const runId = RunId.make('run')
const toolCallId = ToolCallId.make('question')

const withDatabase = <A, E>(
  use: (
    filename: string,
    database: NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>,
  ) => Effect.Effect<A, E, ThreadStore>,
) =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    return yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      yield* database.writer.sql`DROP TABLE threads`

      yield* database.writer.sql`
        CREATE TABLE threads (id TEXT PRIMARY KEY, cwd, system_prompt, model, thinking, speed,
          account, coordinator, project, archived_at, title)
      `

      yield* database.writer.sql`INSERT INTO threads (id, cwd) VALUES (${id}, '/project')`

      return yield* use(filename, database).pipe(Effect.provide(ThreadStore.sqlite(filename)))
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const queued = (input: InputId): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId: input,
  text: 'Work',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
})

const accepted: ThreadEventData = { _tag: 'InputAccepted', inputId, runId }

const answered: ThreadEventData = {
  _tag: 'QuestionAnswered',
  inputId,
  runId,
  toolCallId,
  text: 'Yes',
}

const settled: ThreadEventData = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'Yes' },
}

test.each<{
  state: string
  events: ReadonlyArray<ThreadEventData>
  receipt: Array<ThreadEventData['_tag']>
}>([
  { state: 'no receipt', events: [queued(later)], receipt: [] },
  { state: 'a queued input', events: [queued(inputId)], receipt: ['InputQueued'] },
  {
    state: 'an accepted input',
    events: [queued(inputId), queued(later), accepted],
    receipt: ['InputQueued', 'InputAccepted'],
  },
  {
    state: 'a withdrawn input',
    events: [queued(inputId), { _tag: 'InputWithdrawn', inputId }],
    receipt: ['InputQueued', 'InputWithdrawn'],
  },
  {
    state: 'an answer that still waits for its run',
    events: [answered, settled],
    receipt: ['QuestionAnswered', 'ToolCallFinished'],
  },
  {
    state: 'an answer that a run continued',
    events: [answered, settled, queued(later)],
    receipt: ['QuestionAnswered'],
  },
])('an admission reads $state as the store does', ({ events, receipt }) =>
  withDatabase((filename, database) =>
    Effect.gen(function* () {
      yield* ThreadStore.use((store) => store.appendBatch(id, events))

      const admitted = yield* database.admitThread(id, { inputId })
      const saved = admitted ? yield* admitted.receipt : []

      expect(saved.map(({ _tag }) => _tag)).toEqual(receipt)
      expect(saved).toEqual(yield* readInputReceiptEvents(filename, id, inputId))
      expect(admitted?.thread).toMatchObject({ cwd: '/project', archivedAt: null })
    }),
  ),
)

test('a held tail answers one read of its own thread and cursor', () =>
  withDatabase((_, database) =>
    Effect.gen(function* () {
      yield* ThreadStore.use((store) => store.appendBatch(id, [queued(inputId), accepted]))

      const admit = database.admitThread(id, { after: 1 })
      const other = yield* admit
      const moved = yield* admit
      const discarded = yield* admit
      const held = yield* admit

      discarded?.tail.discard()

      expect(other?.tail.take(ThreadId.make('other'), 1)).toBeUndefined()
      expect(moved?.tail.take(id, 2)).toBeUndefined()
      expect(moved?.tail.take(id, 1)).toBeUndefined()
      expect(discarded?.tail.take(id, 1)).toBeUndefined()
      expect(held?.tail.take(id, 1)?.map(({ sequence }) => sequence)).toEqual([1, 2])
      expect(held?.tail.take(id, 1)).toBeUndefined()
    }),
  ))

test('an open after an admission still repairs a schema that was replaced since', () =>
  withDatabase((filename, database) =>
    Effect.gen(function* () {
      const drop = database.writer.sql`DROP TRIGGER history_revision_update`

      const present = database.reader`
        SELECT 1 AS present FROM sqlite_schema WHERE name = 'history_revision_update'
      `

      const admitted = yield* database.admitThread(id, {})

      expect(admitted).toBeDefined()

      yield* drop

      yield* openEventDatabase(filename)

      yield* drop

      yield* openEventDatabase(filename).pipe(
        Effect.provideService(AdmittedSchema, admitted?.coverage),
      )

      expect(yield* present).toEqual([{ present: 1 }])
    }).pipe(Effect.scoped),
  ))

test('an admission waits in its own reader queue and is refused when that queue is full', () =>
  withDatabase((_, database) =>
    Effect.gen(function* () {
      const start = Effect.forkChild({ startImmediately: true })
      const command = Effect.provideService(ReaderPriority, 'Command')
      const admit = database.admitThread(id, {})

      const pending = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* database.reader.reserve

          yield* database.reader.reserve

          const queue = yield* Effect.replicateEffect(
            start(Effect.scoped(database.reader.reserve).pipe(command)),
            64,
          )

          const refused = yield* start(admit.pipe(command, Effect.flip))
          const thread = yield* start(admit)

          const owner = yield* start(
            admit.pipe(Effect.provideService(ThreadReadPolicy, () => 'Command')),
          )

          expect(refused.pollUnsafe()).toMatchObject({
            _tag: 'Success',
            value: { reason: { _tag: 'LockTimeoutError' } },
          })

          expect(thread.pollUnsafe()).toBeUndefined()
          expect(owner.pollUnsafe()).toBeUndefined()

          return { queue, thread, owner }
        }),
      )

      yield* Fiber.joinAll(pending.queue)

      expect((yield* Fiber.join(pending.thread))?.thread).toMatchObject({ cwd: '/project' })
      expect((yield* Fiber.join(pending.owner))?.thread).toMatchObject({ cwd: '/project' })
    }),
  ))
