import { expect, test } from 'bun:test'

import { InputId, RunId, ResponseId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Schema } from 'effect'

import { observeRun, RunObserver } from '../../thread-runtime/src/run-observation.ts'
import { loopLayer, scriptedProvider, stop, thread } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { MemoryReader } from './context-memory.ts'
import type { WorkerInbound } from './database-protocol.ts'
import { DirectoryInstructions, instructionLoader } from './directory-instructions.ts'
import { readPriorRequest } from './memory-evidence.ts'
import { withdrawSavedInput } from './run-cancellation.ts'
import { stagedThreadScenario } from './staged-thread.fixture.ts'
import { ThreadStore } from './thread-store.ts'
import { defineTool, ToolWorkingDirectory } from './tool-registry.ts'

const look = defineTool({
  name: 'look',
  description: 'Look at a file.',
  outputSchema: Schema.Json,
  inputSchema: Schema.Struct({ path: Schema.String }),
  lockMode: 'shared',
  fileOperations: ({ path }) => [{ operation: 'Read', path }],
  run: () => Effect.succeed('seen'),
})

const earlier = (id: string, text: string, path: string): ReadonlyArray<ThreadEventData> => {
  const runId = RunId.make(id)
  const responseId = ResponseId.make(id)
  const toolCallId = ToolCallId.make(id)
  const inputId = InputId.make(id)

  return [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'inspect',
      mentions: [],
      attachments: [],
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId, runId },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'ToolCall', name: 'look', arguments: { path }, toolCallId },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'seen' },
    },
    { _tag: 'ItemCompleted', runId, responseId, item: { _tag: 'AssistantText', text } },
    { _tag: 'RunEnded', runId },
  ]
}

const runtime = (store: ThreadStore['Service'], find: DirectoryInstructions['Service']['find']) => {
  const provider = scriptedProvider([stop])
  const observed: Array<string> = []

  const sources = observeRun.pipe(
    Layer.provide([
      provider.layer,
      Layer.succeed(ThreadStore, store),
      Layer.succeed(RunObserver, (notice) => {
        observed.push(notice._tag === 'EventAppended' ? notice.event._tag : notice._tag)
      }),
    ]),
  )

  const layer = loopLayer(
    sources,
    [look],
    sources,
    undefined,
    undefined,
    Layer.succeed(DirectoryInstructions, { find }),
  )

  return { layer, requests: provider.requests, observed }
}

test('withdrawal during overlapping preparation cannot unblock handoff or launch after a refused acceptance', () =>
  stagedThreadScenario((store, db, storage) =>
    Effect.gen(function* () {
      const reading = Deferred.makeUnsafe<void>()
      const finding = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()

      const begin = (started: Deferred.Deferred<void>) =>
        Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release))

      const { layer, requests, observed } = runtime(store, () =>
        begin(finding).pipe(Effect.as([{ path: 'app/AGENTS.md', text: 'ignored' }])),
      )

      yield* store.appendBatch(thread, earlier('prior', 'ok', 'app/index.ts'))

      db.run(
        "CREATE TRIGGER refused BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='InputAccepted' BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      yield* Effect.gen(function* () {
        const loop = yield* AgentLoop

        const withdraw = Deferred.makeUnsafe<void>()
        const id = InputId.make('pending')

        const outside = yield* Effect.forkChild(
          Effect.andThen(Deferred.await(withdraw), withdrawSavedInput(thread, id)),
        )

        yield* (yield* ThreadStore).own(thread)

        yield* loop.submit(thread, 'go', 'Interrupt', id)

        const running = yield* Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          const task = yield* Effect.forkChild(Effect.flip(loop.run(thread)), {
            startImmediately: true,
          })

          task.currentDispatcher.flush()

          const overlap = [Deferred.isDoneUnsafe(reading), Deferred.isDoneUnsafe(finding)]

          return { task, overlap }
        }).pipe(Effect.scoped)

        const rejection = yield* Effect.flip(store.settle(thread))

        yield* Deferred.succeed(withdraw, undefined)

        yield* Fiber.join(outside).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

        const failure = yield* Fiber.join(running.task)

        expect(running.overlap).toEqual([true, true])

        expect(failure).toBe(rejection)
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(MemoryReader, () => begin(reading).pipe(Effect.as(undefined))),
      )

      expect(observed).toEqual(['InputQueued', 'InputWithdrawn'])
      expect(requests).toEqual([])

      expect((yield* store.read(thread)).slice(-2).map((e) => e._tag)).toEqual([
        'InputQueued',
        'InputWithdrawn',
      ])
    }),
  ))

test('a compaction discards early directory results and loads instructions for only the surviving paths', () =>
  stagedThreadScenario((store, db) =>
    Effect.gen(function* () {
      const paths: Array<ReadonlyArray<string>> = []

      const { layer, requests, observed } = runtime(store, (_, touched) =>
        Effect.sync(() => {
          paths.push(touched)

          const compacted = db
            .query(
              "SELECT 1 FROM thread_events WHERE json_extract(payload,'$._tag')='HistoryCompacted'",
            )
            .get()

          return [{ path: 'keep/AGENTS.md', text: compacted ? 'fresh' : 'stale' }]
        }),
      )

      yield* store.appendBatch(thread, [
        ...earlier('first', 'x'.repeat(7000), 'old/index.ts'),
        ...earlier('second', 'ok', 'keep/index.ts'),
      ])

      yield* Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* (yield* ThreadStore).own(thread)

        yield* loop.submit(thread, 'next', 'Interrupt')

        yield* loop.run(thread)
      }).pipe(Effect.provide(layer))

      expect(paths).toEqual([['old/index.ts', 'keep/index.ts'], ['keep/index.ts']])

      expect(observed.slice(1, 5)).toEqual([
        'InputAccepted',
        'HistoryCompacted',
        'InstructionsLoaded',
        'InputHandoff',
      ])

      expect(requests[0]?.messages.at(-1)).toMatchObject({
        _tag: 'RunNote',
        text: expect.stringContaining('fresh'),
      })
    }),
  ))

test('instruction delivery stages behind a busy writer without becoming visible to readers', () =>
  stagedThreadScenario((store, db, storage) =>
    Effect.gen(function* () {
      const load = yield* instructionLoader(
        store,
        ToolWorkingDirectory.fixed('/project'),
        ({ arguments: input }) => look.fileOperations(input),
      ).pipe(
        Effect.provideService(DirectoryInstructions, {
          find: () => Effect.succeed([{ path: 'app/AGENTS.md', text: 'stay' }]),
        }),
      )

      yield* store.appendBatch(thread, earlier('touch', 'ok', 'app/a.ts'))

      yield* store.own(thread)

      const history = yield* store.readForRun(thread)

      const published = yield* Effect.gen(function* () {
        yield* storage.writer.sql.reserve

        const writing = yield* Effect.forkChild(load(thread, RunId.make('next'), history, true), {
          startImmediately: true,
        })

        const events = yield* store.readForRun(thread)

        expect(events.at(-1)?._tag).toBe('InstructionsLoaded')
        expect(db.query('SELECT max(sequence) FROM thread_events').values()).toEqual([[7]])

        return writing.pollUnsafe()?._tag
      }).pipe(Effect.scoped)

      expect(published).toBe('Success')

      yield* store.settle(thread)

      expect(db.query('SELECT max(sequence) FROM thread_events').values()).toEqual([[8]])
    }),
  ))

test('the launch and handoff wait even when acceptance succeeded but instruction persistence fails', () =>
  stagedThreadScenario((store, db) =>
    Effect.gen(function* () {
      const { layer, requests, observed } = runtime(store, () =>
        Effect.succeed([{ path: 'app/AGENTS.md', text: 'pending' }]),
      )

      yield* store.appendBatch(thread, earlier('prior', 'ok', 'app/index.ts'))

      db.run(
        "CREATE TRIGGER refused BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='InstructionsLoaded' BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      const failure = yield* Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* (yield* ThreadStore).own(thread)

        yield* loop.submit(thread, 'go', 'Interrupt')

        return yield* Effect.flip(loop.run(thread))
      }).pipe(Effect.provide(layer))

      expect(failure._tag).toBe('ThreadStoreError')
      expect(observed).toEqual(['InputQueued', 'InputAccepted', 'RunPaused'])
      expect(requests).toEqual([])
    }),
  ))

test('an evidence lookup opens its reader snapshot only after the staged source is durable', () => {
  let onRead: (() => void) | undefined

  class EvidenceReader extends Worker {
    override postMessage(message: WorkerInbound) {
      super.postMessage(message)

      if (message._tag === 'Query' || message._tag === 'Lookups') {
        onRead?.()
      }
    }
  }

  return stagedThreadScenario(
    (store, db, storage) =>
      Effect.gen(function* () {
        let atRead: number | undefined

        yield* store.own(thread)

        const lookup = yield* Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          yield* store.stage(thread, earlier('before', 'ok', 'app/index.ts'))

          const read = readPriorRequest(store, thread, 1, {
            _tag: 'HistoryCompacted',
            firstKept: 8,
            runId: RunId.make('after'),
            reason: 'Trigger',
            summary: 'Older requests',
            excerpts: [],
            dropped: 0,
          })

          onRead = () => {
            atRead ??= db.query('SELECT sequence FROM thread_events').values().length
          }

          return yield* Effect.forkChild(read, { startImmediately: true })
        }).pipe(Effect.scoped)

        expect(yield* Fiber.join(lookup)).toBe('inspect')
        expect(atRead).toBe(7)
      }),
    (url, readonly) => (readonly ? new EvidenceReader(url) : new Worker(url)),
  )
})
