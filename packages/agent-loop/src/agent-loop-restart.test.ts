import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ToolCallId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'

import {
  assistantText,
  hold,
  responseEnded,
  loopScenario,
  scriptedProvider,
  signal,
  stop,
  thread,
  testTool,
  toolCall,
  writeMarker,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import { ThreadStore } from './thread-store.ts'

const withDatabase = async <A>(
  scenario: (
    database: string,
    marker: string,
  ) => Generator<Effect.Effect<unknown, unknown>, A, never>,
): Promise<A> => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-loop-'))

  try {
    return await Effect.runPromise(
      Effect.fnUntraced(scenario)(join(directory, 'thread.sqlite'), join(directory, 'marker')).pipe(
        Effect.timeout('30 seconds'),
      ),
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('commits cancellation before tool results and keeps the run closed', async () => {
  const observed = await withDatabase(function* (database) {
    const started = Deferred.makeUnsafe<void>()
    const waiting = Deferred.makeUnsafe<void>()

    const before = scriptedProvider([
      () =>
        Stream.make(toolCall('exec', 'cell', { code: 'await tools.hold({})' })).pipe(
          Stream.concat(hold(waiting)),
        ),
    ])

    const events = yield* loopScenario(
      before.layer,
      [
        testTool('hold', {
          lockMode: 'shared',
          run: () => signal(started).pipe(Effect.andThen(Effect.never)),
        }),
      ],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, 'wait here', 'Interrupt')

        yield* loop.run(thread).pipe(Effect.forkScoped)

        yield* Deferred.await(started)

        yield* Deferred.await(waiting)

        yield* loop.cancel(thread)

        return yield* store.read(thread)
      }),
      database,
    )

    const after = scriptedProvider([stop])

    const reopened = yield* loopScenario(
      after.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.run(thread)

        return yield* store.read(thread)
      }),
      database,
    )

    const cellId = events.find((event) => event._tag === 'CellStarted')?.cellId

    return { events, reopened, cellId, runId: before.requestAt(0).runId, requests: after.requests }
  })

  expect(observed.reopened.filter((event) => event._tag === 'ResponseInterrupted')).toMatchObject([
    { runId: observed.runId, reason: 'Cancellation' },
  ])

  expect(
    observed.events.filter(
      (event) => event._tag === 'RunCancelled' || event._tag === 'ToolCallFinished',
    ),
  ).toMatchObject([
    { _tag: 'RunCancelled', runId: observed.runId },
    {
      _tag: 'ToolCallFinished',
      runId: observed.runId,
      toolCallId: 'cell',
      outcome: { _tag: 'Completed', content: `Script running with cell ID ${observed.cellId}` },
    },
    {
      _tag: 'ToolCallFinished',
      runId: observed.runId,
      nested: { cellId: observed.cellId, line: 1 },
      outcome: { _tag: 'Cancelled' },
    },
  ])

  expect(observed.reopened).toEqual(observed.events)
  expect(observed.requests).toEqual([])
})

test('acknowledges durable cancellation when the run fails while settling', async () => {
  const observed = await withDatabase(function* (database) {
    const started = Deferred.makeUnsafe<void>()
    const interrupting = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()

    const provider = scriptedProvider([
      () =>
        Stream.make(
          toolCall('exec', 'cell', { code: 'await tools.hold({})' }),
          responseEnded('ToolUse'),
        ),
    ])

    const { run, cancel, events } = yield* loopScenario(
      provider.layer,
      [
        testTool('hold', {
          lockMode: 'shared',
          run: () =>
            signal(started).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                signal(interrupting).pipe(Effect.andThen(Deferred.await(release))),
              ),
            ),
        }),
      ],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* Effect.sync(() => {
          using sqlite = new Database(database)

          sqlite.run(`
            CREATE TRIGGER reject_tool_result BEFORE INSERT ON thread_events
            WHEN json_extract(NEW.payload, '$._tag') = 'ToolCallFinished'
            BEGIN SELECT RAISE(ABORT, 'tool result write failed'); END
          `)
        })

        yield* loop.submit(thread, 'wait here', 'Interrupt')

        const running = yield* loop.run(thread).pipe(Effect.result, Effect.forkScoped)

        yield* Deferred.await(started)

        const cancelling = yield* loop.cancel(thread).pipe(Effect.result, Effect.forkScoped)

        yield* Deferred.await(interrupting)

        yield* signal(release)

        const cancel = yield* Fiber.join(cancelling)
        const run = yield* Fiber.join(running)

        return { run, cancel, events: yield* store.read(thread) }
      }),
      database,
    )

    return { run, cancel, events, runId: provider.requestAt(0).runId }
  })

  expect(observed.run).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ThreadStoreError', operation: 'append' },
  })

  expect(observed.cancel._tag).toBe('Success')

  expect(observed.events.filter((event) => event._tag === 'RunCancelled')).toMatchObject([
    { _tag: 'RunCancelled', runId: observed.runId },
  ])
})

test('records a thread store failure when the run remains open', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('Not committed'), responseEnded()),
  ])

  const { failure, events } = await withDatabase(function* (database) {
    using sqlite = new Database(database)

    yield* ThreadStore.use((store) => store.read(thread)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    sqlite.run(`
      CREATE TRIGGER reject_assistant_item BEFORE INSERT ON thread_events
      WHEN json_extract(NEW.payload, '$._tag') = 'ItemCompleted'
      BEGIN SELECT RAISE(ABORT, 'assistant item write failed'); END
    `)

    return yield* loopScenario(
      provider.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, 'Save an answer.', 'Interrupt')

        return { failure: yield* Effect.flip(loop.run(thread)), events: yield* store.read(thread) }
      }),
      database,
    )
  })

  expect(failure).toMatchObject({ _tag: 'ThreadStoreError', operation: 'append' })

  expect(events.at(-1)).toMatchObject({
    _tag: 'RunPaused',
    runId: provider.requestAt(0).runId,
    reason: 'ThreadStoreFailed',
    message: 'The agent loop could not read or write the thread history.',
  })
})

test('delivers input queued before restart exactly once', async () => {
  const observed = await withDatabase(function* (database) {
    const before = scriptedProvider([])

    const queued = yield* loopScenario(
      before.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const inputId = yield* loop.submit(thread, 'queued before restart', 'Interrupt')

        return { inputId, events: yield* store.read(thread) }
      }),
      database,
    )

    const after = scriptedProvider([stop])

    const events = yield* loopScenario(
      after.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.run(thread)

        yield* loop.run(thread)

        return yield* store.read(thread)
      }),
      database,
    )

    return { queued, events, requests: after.requests }
  })

  expect(observed.queued.events).toEqual([
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      sequence: 1,
      recordedAt: expect.any(Number),
      inputId: observed.queued.inputId,
      delivery: 'Interrupt',
      text: 'queued before restart',
    },
  ])

  expect(observed.events).toMatchObject([
    { _tag: 'InputQueued', sequence: 1 },
    { _tag: 'InputAccepted', sequence: 2, inputId: observed.queued.inputId },
    { _tag: 'ResponseStarted', sequence: 3 },
    { _tag: 'ResponseEnded', sequence: 4 },
    { _tag: 'RunEnded', sequence: 5 },
  ])

  expect(observed.requests.map((request) => request.messages)).toEqual([
    [{ _tag: 'UserMessage', attachments: [], mentions: [], text: 'queued before restart' }],
  ])
})

test.each([
  {
    reason: 'DeadlineExpired',
    boundary: { _tag: 'RunEnded', failure: { reason: 'DeadlineExpired' } },
    outcome: { _tag: 'Failure', failure: { reason: 'DeadlineExpired' } },
  },
  { reason: 'Completed', boundary: { _tag: 'RunEnded' }, outcome: { _tag: 'Success' } },
  {
    reason: 'OutputLimit',
    boundary: { _tag: 'RunEnded', failure: { reason: 'OutputLimitReached' } },
    outcome: { _tag: 'Failure', failure: { reason: 'OutputLimitReached' } },
  },
] as const)(
  'recovers a committed $reason response without another model request',
  async ({ reason, boundary, outcome }) => {
    const before = scriptedProvider([
      () => Stream.make(assistantText('saved'), responseEnded(reason)),
    ])

    const after = scriptedProvider([stop])

    const { events, result } = await withDatabase(function* (database) {
      yield* loopScenario(
        before.layer,
        [],
        Effect.gen(function* () {
          const loop = yield* AgentLoop

          yield* loop.submit(thread, 'answer', 'Interrupt')

          yield* Effect.result(loop.run(thread))
        }),
        database,
      )

      using sqlite = new Database(database)

      sqlite.run(`
        DELETE FROM thread_events WHERE sequence > (
          SELECT MAX(sequence) FROM thread_events WHERE json_extract(payload, '$._tag') = 'ResponseEnded'
        )
      `)

      return yield* loopScenario(
        after.layer,
        [],
        Effect.gen(function* () {
          const loop = yield* AgentLoop
          const store = yield* ThreadStore

          const result = yield* Effect.result(loop.run(thread))

          return { result, events: yield* store.read(thread) }
        }),
        database,
      )
    })

    expect(after.requests).toHaveLength(0)
    expect(result).toMatchObject(outcome)

    expect(events.slice(-2)).toMatchObject([
      { _tag: 'ResponseEnded', responseId: before.requestAt(0).responseId },
      { ...boundary, runId: before.requestAt(0).runId },
    ])
  },
)

test('keeps queued follow-up input out of a resumed run', async () => {
  const observed = await withDatabase(function* (database) {
    const before = scriptedProvider([
      () => Stream.make(responseEnded('Unfinished')),
      () =>
        Stream.fail(
          new ProviderError({ reason: 'ProviderUnavailable', message: 'Fixture stream failed.' }),
        ),
    ])

    const queued = yield* loopScenario(
      before.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const initial = yield* loop.submit(thread, 'initial input', 'Interrupt')
        const failure = yield* loop.run(thread).pipe(Effect.flip)
        const followUp = yield* loop.submit(thread, 'older follow-up', 'FollowUp')
        const interrupt = yield* loop.submit(thread, 'newer interrupt', 'Interrupt')

        return { initial, failure, followUp, interrupt }
      }),
      database,
    )

    const after = scriptedProvider([stop, stop])

    const events = yield* loopScenario(
      after.layer,
      [],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.run(thread)

        return yield* store.read(thread)
      }),
      database,
    )

    return { queued, events, initialRun: before.requestAt(0).runId, after }
  })

  const { queued, events, initialRun, after } = observed
  const resumed = after.requestAt(0)

  expect(queued.failure).toMatchObject({ _tag: 'ProviderError', reason: 'ProviderUnavailable' })
  expect(resumed.runId).toBe(initialRun)

  expect(resumed.messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'initial input' },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'newer interrupt' },
  ])

  const next = after.requestAt(1)

  expect(next.runId).not.toBe(initialRun)

  expect(next.messages.at(-1)).toEqual({
    _tag: 'UserMessage',
    attachments: [],
    mentions: [],
    text: 'older follow-up',
  })

  expect(events.filter((event) => event._tag !== 'InputQueued')).toMatchObject([
    { _tag: 'InputAccepted', inputId: queued.initial, runId: initialRun },
    { _tag: 'ResponseStarted', runId: initialRun },
    { _tag: 'ResponseEnded', runId: initialRun, decision: 'Continue' },
    { _tag: 'ResponseStarted', runId: initialRun },
    { _tag: 'ResponseFailed', runId: initialRun, reason: 'ProviderUnavailable' },
    { _tag: 'RunPaused', runId: initialRun, reason: 'ProviderUnavailable' },
    { _tag: 'InputAccepted', inputId: queued.interrupt, runId: initialRun },
    { _tag: 'ResponseStarted', runId: initialRun },
    { _tag: 'ResponseEnded', runId: initialRun },
    { _tag: 'RunEnded', runId: initialRun },
    { _tag: 'InputAccepted', inputId: queued.followUp, runId: next.runId },
    { _tag: 'ResponseStarted', runId: next.runId },
    { _tag: 'ResponseEnded', runId: next.runId },
    { _tag: 'RunEnded', runId: next.runId },
  ])
})

test('rejects a repeated tool call ID after reopening SQLite', async () => {
  const observed = await withDatabase(function* (database, marker) {
    const call = toolCall('exec', 'write-once', {
      code: 'text(await tools["write-marker"]({}))',
    })

    const tools = [
      testTool('write-marker', {
        lockMode: 'exclusive',
        run: () => writeMarker(marker).pipe(Effect.as('wrote marker')),
      }),
    ]

    const before = scriptedProvider([
      () =>
        Stream.make(call).pipe(
          Stream.concat(
            Stream.fail(
              new ProviderError({
                reason: 'ProviderUnavailable',
                message: 'Fixture stream failed.',
              }),
            ),
          ),
        ),
    ])

    const initialFailure = yield* loopScenario(
      before.layer,
      tools,
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(thread, 'write once', 'Interrupt')

        return yield* loop.run(thread).pipe(Effect.flip)
      }),
      database,
    )

    const after = scriptedProvider([() => Stream.make(call, responseEnded('ToolUse')), stop])

    const { retry, events } = yield* loopScenario(
      after.layer,
      tools,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const retry = yield* loop.run(thread).pipe(Effect.result)

        return { retry, events: yield* store.read(thread) }
      }),
      database,
    )

    return {
      initialFailure,
      retry,
      events,
      marker: yield* Effect.promise(() => readFile(marker, 'utf8')),
      initialRun: before.requestAt(0).runId,
      resumedRun: after.requestAt(0).runId,
    }
  })

  expect(observed.initialFailure).toMatchObject({
    _tag: 'ProviderError',
    reason: 'ProviderUnavailable',
  })

  expect(observed.resumedRun).toBe(observed.initialRun)

  expect(observed.retry).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'DuplicateToolCall' },
  })

  expect(observed.events.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
    {
      runId: observed.initialRun,
      nested: { line: 1 },
      outcome: { _tag: 'Completed', content: 'wrote marker' },
    },
    {
      runId: observed.initialRun,
      toolCallId: 'write-once',
      outcome: { _tag: 'Completed', content: 'Script completed.\nwrote marker' },
    },
  ])

  expect(observed.marker).toBe('x')
})

const crashChild = (database: string, marker: string) => {
  const fixture = fileURLToPath(new URL('./agent-loop-crash.fixture.ts', import.meta.url))

  return Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, fixture, database, marker], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'inherit',
      }),
    ),
    (child) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => child.exited)

        return {
          marker: yield* Effect.promise(() => readFile(marker, 'utf8')),
          signal: child.signalCode,
        }
      }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }

        await child.exited
      }),
  )
}

const recoverAfterCrash = () =>
  withDatabase(function* (database, marker) {
    const crashed = yield* crashChild(database, marker)

    const beforeRestart = yield* Effect.gen(function* () {
      const store = yield* ThreadStore

      return yield* store.read(thread)
    }).pipe(Effect.provide(ThreadStore.sqlite(database)))

    const provider = scriptedProvider([stop])

    const tools = [
      testTool('write-marker', {
        lockMode: 'exclusive',
        run: () => writeMarker(marker).pipe(Effect.as('wrote marker')),
      }),
    ]

    const recovered = yield* loopScenario(
      provider.layer,
      tools,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.run(thread)

        return yield* store.read(thread)
      }),
      database,
    )

    const markerAfterRecovery = yield* Effect.promise(() => readFile(marker, 'utf8'))

    const thirdProvider = scriptedProvider([])

    const third = yield* loopScenario(
      thirdProvider.layer,
      tools,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const result = yield* loop.run(thread).pipe(Effect.result)

        return { result, events: yield* store.read(thread) }
      }),
      database,
    )

    return {
      crashed,
      beforeRestart,
      recovered,
      markerAfterRecovery,
      requests: provider.requests,
      third,
      thirdRequests: thirdProvider.requests,
    }
  })

describe('after a process crash', () => {
  let observed: Awaited<ReturnType<typeof recoverAfterCrash>>

  beforeAll(async () => {
    observed = await recoverAfterCrash()
  })

  test('retires the started nested call after SIGKILL without running it again', () => {
    const cellId = observed.beforeRestart.find((event) => event._tag === 'CellStarted')?.cellId

    expect(observed.crashed).toEqual({ marker: 'x', signal: 'SIGKILL' })

    expect(
      observed.beforeRestart.flatMap((event) =>
        event._tag === 'ToolCallStarted' && event.nested
          ? [[String(event.nested.cellId), event.nested.line, event.nested.name]]
          : [],
      ),
    ).toEqual([
      [String(cellId), 2, 'checkpoint'],
      [String(cellId), 3, 'write-marker'],
    ])

    expect(
      observed.beforeRestart.filter((event) => event._tag === 'ToolCallFinished'),
    ).toMatchObject([
      {
        toolCallId: 'cell',
        outcome: { _tag: 'Completed', content: `Script running with cell ID ${cellId}` },
      },
      {
        nested: { cellId, line: 2 },
        outcome: { _tag: 'Completed', content: 'recorded before crash' },
      },
    ])

    expect(observed.recovered.slice(observed.beforeRestart.length)).toMatchObject([
      { _tag: 'ResponseInterrupted', reason: 'Restart' },
      {
        _tag: 'ToolCallFinished',
        nested: { cellId, line: 3 },
        outcome: { _tag: 'InterruptedByRestart' },
      },
      { _tag: 'CellEnded', cellId, status: 'InterruptedByRestart' },
      { _tag: 'ResponseStarted', attempt: 1 },
      { _tag: 'ResponseEnded' },
      { _tag: 'RunEnded' },
    ])

    expect(observed.markerAfterRecovery).toBe('x')
    expect(observed.requests).toHaveLength(1)

    expect(observed.requests[0]?.messages.slice(-2)).toEqual([
      {
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('cell'),
        outcome: { _tag: 'Completed', content: `Script running with cell ID ${cellId}` },
      },
      {
        _tag: 'RunNote',
        text: `Restart interrupted cell ${cellId}. Its tools may have partly run. The cell was not replayed.`,
      },
    ])
  })

  test('appends no recovery events on a third loop instance', () => {
    expect(observed.third.result._tag).toBe('Success')
    expect(observed.third.events).toEqual(observed.recovered)
    expect(observed.thirdRequests).toEqual([])
  })
})

test('resumes a run saved with direct tool calls through code mode only', async () => {
  const observed = await withDatabase(function* (database) {
    const legacy = {
      runId: 'legacy-run',
      responseId: 'legacy-response',
    }

    const call = (toolCallId: string) => ({
      _tag: 'ItemCompleted',
      ...legacy,
      item: { _tag: 'ToolCall', toolCallId, name: 'read', arguments: {} },
    })

    yield* Effect.flatMap(ThreadStore, (store) =>
      store.appendBatch(
        thread,
        [
          {
            _tag: 'InputQueued',
            inputId: 'legacy-input',
            text: 'read twice',
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          },
          { _tag: 'InputAccepted', inputId: 'legacy-input', runId: legacy.runId },
          call('saved'),
          { _tag: 'ToolCallStarted', runId: legacy.runId, toolCallId: 'saved' },
          {
            _tag: 'ToolCallFinished',
            runId: legacy.runId,
            toolCallId: 'saved',
            outcome: { _tag: 'Completed', content: 'saved result' },
          },
          call('queued'),
          {
            _tag: 'ResponseEnded',
            ...legacy,
            model: 'stub',
            usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            promptCharacters: 10,
          },
        ].map((event) => Schema.decodeUnknownSync(ThreadEventData)(event)),
      ),
    ).pipe(Effect.provide(ThreadStore.sqlite(database)))

    let reads = 0

    const provider = scriptedProvider([
      () =>
        Stream.make(
          toolCall('read', 'direct'),
          toolCall('exec', 'cell', { code: 'text(await tools.read({}))' }),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    yield* loopScenario(
      provider.layer,
      [
        testTool('read', {
          lockMode: 'shared',
          run: () =>
            Effect.sync(() => {
              reads++

              return 'fresh result'
            }),
        }),
      ],
      Effect.flatMap(AgentLoop, (loop) => loop.run(thread)),
      database,
    )

    const results = (index: number) =>
      provider
        .requestAt(index)
        .messages.flatMap((message) => (message._tag === 'ToolResult' ? [message] : []))

    return { first: results(0), second: results(1), reads }
  })

  expect(observed.first).toEqual([
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('saved'),
      outcome: { _tag: 'Completed', content: 'saved result' },
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('queued'),
      outcome: { _tag: 'NotRunAfterRestart' },
    },
  ])

  expect(observed.second.slice(2)).toEqual([
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('direct'),
      outcome: { _tag: 'Failed', message: 'Unknown tool: read' },
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('cell'),
      outcome: { _tag: 'Completed', content: 'Script completed.\nfresh result' },
    },
  ])

  expect(observed.reads).toBe(1)
})
