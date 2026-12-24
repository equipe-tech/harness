import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import { modelResponseSpan } from '@harness/contracts/server-trace'
import { Deferred, Effect, Option, Stream, Tracer, TxReentrantLock } from 'effect'

import { assistantText, responseEnded, testTool, thread, toolCall } from './agent-loop.fixture.ts'
import type { ProviderEvent } from './model-provider.ts'
import { makeResponseRunner } from './run-response.ts'
import { releaseForWait, settleWaits } from './run-waits.ts'
import { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

const run = (
  stream: (store: typeof ThreadStore.Service) => Stream.Stream<ProviderEvent>,
  reject = false,
) =>
  Effect.gen(function* () {
    const sqlite = yield* ThreadStore
    const stop = yield* Deferred.make<void>()
    const cancel = yield* Deferred.make<void>()
    const lock = yield* TxReentrantLock.make()
    const runId = RunId.make('run')

    yield* sqlite.append(thread, { _tag: 'InputAccepted', inputId: InputId.make('input'), runId })

    const writes: Array<ReadonlyArray<string>> = []
    const spans: Array<Tracer.Span> = []

    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)

        if (options.name === modelResponseSpan) {
          spans.push(span)
        }

        return span
      },
    })

    const store = ThreadStore.of({
      ...sqlite,
      appendBatch: (id, events, output, ifActive) => {
        if (reject) {
          return Effect.fail(new ThreadStoreError({ operation: 'append', cause: 'refused' }))
        }

        return sqlite
          .appendBatch(id, events, output, ifActive)
          .pipe(
            Effect.tap((saved) => Effect.sync(() => writes.push(saved.map(({ _tag }) => _tag)))),
          )
      },
    })

    const registry = ToolRegistry.make([
      testTool('read', { lockMode: 'none', run: () => Effect.succeed('result') }),
    ])

    const runner = makeResponseRunner(
      store,
      { models: [], stream: () => stream(store) },
      Effect.succeed,
      () => Deferred.succeed(stop, undefined),
      () => Effect.void,
    )

    const phase = {
      _tag: 'Streaming',
      run: {
        id: runId,
        cancel,
        lock,
        done: Deferred.makeUnsafe<void>(),
        callIds: new Set(),
        authorize: store.isRunActive(thread, runId),
      },
      pendingWorkers: new Set(),
      stop,
      compactedForOverflow: false,
      withheldForRejection: false,
      retries: 0,
      startAt: 0,
      executeCall: makeToolPipeline(store, registry, ToolWorkingDirectory.fixed('/fixture')),
      rebuild: Effect.die('unexpected rebuild'),
      request: {
        threadId: thread,
        runId,
        responseId: ResponseId.make('response'),
        model: 'fixture',
        systemPrompt: 'Fixture',
        thinking: 'off',
        speed: 'standard',
        account: Option.none(),
        messages: [],
        tools: registry.definitions,
      },
    } satisfies Parameters<typeof runner>[0]

    const settled = yield* runner(phase, Effect.void).pipe(Effect.withTracer(tracer))

    const released = yield* releaseForWait(store, undefined, phase, settled)

    yield* settleWaits(store, phase, settled, released, Effect.void)

    return {
      settled,
      writes,
      events: (yield* sqlite.read(thread)).slice(1),
      trace: spans[0]?.attributes,
    }
  }).pipe(
    Effect.provide(ThreadStore.sqlite(':memory:')),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('commits the last closed item with the adjacent end and ignores the chunk tail', async () => {
  const { writes, events, trace } = await run(() =>
    Stream.make(
      assistantText('first'),
      assistantText('last'),
      responseEnded('Length'),
      assistantText('ignored'),
      responseEnded(),
    ),
  )

  expect(writes).toEqual([['ItemCompleted', 'ResponseEnded']])

  expect(events).toMatchObject([
    { _tag: 'ItemCompleted', item: { text: 'first' } },
    { _tag: 'ItemCompleted', item: { text: 'last' } },
    { _tag: 'ResponseEnded', decision: 'OutputLimitReached' },
  ])

  expect(trace?.get('stopReason')).toBe('Length')
})

test('leaves neither item nor decision after a rejected terminal batch', async () => {
  const { settled, events } = await run(
    () => Stream.make(assistantText('last'), responseEnded()),
    true,
  )

  expect(settled.response).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ThreadStoreError' } })
  expect(settled.ended).toEqual(Option.none())
  expect(events).toEqual([])
})

test('commits the item before pulling another chunk for the response end', async () => {
  const { writes, events } = await run((store) =>
    Stream.make(assistantText('now')).pipe(
      Stream.concat(
        Stream.fromEffect(
          store.read(thread).pipe(
            Effect.orDie,
            Effect.map((saved) => responseEnded('Stop', saved.at(-1)?._tag !== 'ItemCompleted')),
          ),
        ),
      ),
    ),
  )

  expect(writes).toEqual([])
  expect(events.at(-1)).toMatchObject({ _tag: 'ResponseEnded', decision: 'End' })
})

test('does not observe or persist the rest of a chunk after an interrupt', async () => {
  const { settled, events, trace } = await run(() =>
    Stream.make(
      { _tag: 'TextDelta', text: 'interrupt' },
      assistantText('ignored'),
      responseEnded(),
    ),
  )

  expect(settled.interrupted).toBe(true)
  expect(events).toEqual([])
  expect(trace?.get('outcome')).toBe('Unfinished')
})

test('commits a ready direct call and its start with the continuation decision', async () => {
  const { writes, events } = await run(() => Stream.make(toolCall('read'), responseEnded()))

  expect(writes).toEqual([['ItemCompleted', 'ToolCallStarted', 'ResponseEnded']])

  expect(events).toMatchObject([
    { _tag: 'ItemCompleted' },
    { _tag: 'ToolCallStarted' },
    { _tag: 'ResponseEnded', decision: 'Continue' },
    { _tag: 'ToolCallFinished', outcome: { _tag: 'Completed', content: 'result' } },
  ])
})

test('reserves the end for a pending question even after another closed item', async () => {
  const { writes, events } = await run(() =>
    Stream.make(
      toolCall('ask', 'question', { questions: [{ question: 'What next?' }] }),
      assistantText('waiting'),
      responseEnded(),
    ),
  )

  expect(writes).toEqual([['ResponseEnded', 'QuestionAsked']])

  expect(events.map(({ _tag }) => _tag)).toEqual([
    'ItemCompleted',
    'ItemCompleted',
    'ResponseEnded',
    'QuestionAsked',
  ])
})
