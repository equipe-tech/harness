import { expect, test } from 'bun:test'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NoticeId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  answer,
  assistantText,
  exec,
  runWithDelegation,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  stubModel,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import type { ModelRequest, ProviderEvent } from './model-provider.ts'
import { CommandWaitStarted } from './nested-waits.ts'
import { TaskDelegation } from './task-delegation.ts'
import { projectOpenTasks, projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { Tool } from './tool-registry.ts'

const lead = ThreadId.make('lead')

const unguarded = Layer.effect(
  ThreadStore,
  Effect.map(ThreadStore, (store) => ({
    ...store,
    appendBatch: (id, events, output) => store.appendBatch(id, events, output),
  })),
).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

const provide = (scripts: Parameters<typeof scriptedProvider>[0]) =>
  scriptedProvider(scripts, [{ ...stubModel, contextWindow: 200_000 }])

const runLoop = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  tools: ReadonlyArray<Tool> = [],
) => runWithDelegation(provider, TaskDelegation.layer(), program, tools, unguarded)

const notify = (text: string) =>
  Effect.flatMap(AgentLoop, (loop) =>
    loop.queueNotice(
      thread,
      { notice: NoticeId.make(text), source: lead, text },
      { coordination: { source: lead, target: thread } },
    ),
  )

const start = Effect.gen(function* () {
  const loop = yield* AgentLoop

  yield* loop.submit(thread, 'Do the work.', 'Interrupt')

  return yield* Effect.forkChild(loop.run(thread))
})

const again = Effect.flatMap(AgentLoop, (loop) => loop.run(thread))
const history = Effect.flatMap(ThreadStore, (store) => store.read(thread))

const pausedAt = (
  started: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
  before: ReadonlyArray<ProviderEvent>,
  after: ReadonlyArray<ProviderEvent>,
) =>
  Stream.fromIterable(before).pipe(
    Stream.concat(
      Stream.fromEffect(Effect.andThen(signal(started), Deferred.await(release))).pipe(
        Stream.drain,
      ),
    ),
    Stream.concat(Stream.fromIterable(after)),
  )

const gates = () => ({
  started: Deferred.makeUnsafe<void>(),
  release: Deferred.makeUnsafe<void>(),
})

const heard = (request: ModelRequest, text: string) =>
  request.messages.filter(
    (message) => message._tag === 'RunNote' && message.text.endsWith(`: "${text}"`),
  ).length

const count = (events: ReadonlyArray<ThreadEvent>, tag: ThreadEvent['_tag']) =>
  events.filter((event) => event._tag === tag).length

test('a notice leaves the streaming response whole and opens the next request of the run', async () => {
  const { started, release } = gates()

  const provider = provide([
    () =>
      pausedAt(
        started,
        release,
        [assistantText('Working.')],
        [exec('step', 'text("done")'), responseEnded('ToolUse')],
      ),
    stop,
  ])

  const events = await runLoop(
    provider,
    Effect.gen(function* () {
      const running = yield* start

      yield* Deferred.await(started)

      expect(yield* notify('hold')).toBe('queued')
      expect(yield* notify('hold')).toBe('repeated')

      yield* signal(release)

      yield* Fiber.join(running)

      expect(yield* notify('hold')).toBe('repeated')

      return yield* history
    }),
  )

  const next = provider.requestAt(1)

  expect(next.runId).toBe(provider.requestAt(0).runId)
  expect(heard(next, 'hold')).toBe(1)

  expect(next.messages.find((message) => message._tag === 'ModelResponse')?.items).toMatchObject([
    { _tag: 'AssistantText', text: 'Working.' },
    { _tag: 'ToolCall', toolCallId: 'step' },
  ])

  expect(count(events, 'ThreadNoticeRead')).toBe(1)
  expect(count(events, 'RunEnded')).toBe(1)
})

const long = (index: number) => `${index} `.padEnd(2000, '\u6f22')

test('a thread keeps at most 32 unread notices, which fit in the smallest context window', async () => {
  const provider = provide([stop, stop])

  await runLoop(
    provider,
    Effect.gen(function* () {
      for (let index = 0; index < 32; index += 1) {
        expect(yield* notify(long(index))).toBe('queued')
      }

      expect(yield* notify('one more')).toBe('full')
      expect(yield* notify(long(31))).toBe('repeated')
      expect(count(yield* history, 'ThreadNoticeQueued')).toBe(32)

      yield* Fiber.join(yield* start)

      const notes = provider
        .requestAt(0)
        .messages.flatMap((message) => (message._tag === 'RunNote' ? [message.text] : []))

      expect(notes).toHaveLength(32)
      expect(notes.join('').length).toBeLessThan(100_000)
      expect(yield* notify('one more')).toBe('queued')
    }),
  )
})

test('a notice during the final response waits for the next run', async () => {
  const { started, release } = gates()

  const provider = provide([
    () => pausedAt(started, release, [assistantText('Final answer.')], [responseEnded()]),
    stop,
  ])

  await runLoop(
    provider,
    Effect.gen(function* () {
      const running = yield* start

      yield* Deferred.await(started)

      yield* notify('hold')

      yield* signal(release)

      yield* Fiber.join(running)

      yield* again

      const ended = yield* history

      expect(provider.requests).toHaveLength(1)
      expect(ended.at(-1)?._tag).toBe('RunEnded')
      expect(count(ended, 'ThreadNoticeRead')).toBe(0)

      yield* Fiber.join(yield* start)

      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
    }),
  )
})

test('a mutation that a cell started finishes before the notice opens the next request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-notice-'))

  const file = join(directory, 'patched')
  const { started, release } = gates()
  const waiting = Deferred.makeUnsafe<void>()

  const patch = testTool('patch', {
    lockMode: 'exclusive',
    run: () =>
      Effect.gen(function* () {
        yield* signal(started)

        yield* Deferred.await(release)

        for (let line = 0; line < 200; line += 1) {
          yield* Effect.promise(() => appendFile(file, 'x'))
        }

        return 'patched'
      }),
  })

  const provider = provide([
    () =>
      Stream.make(
        exec('edit', 'await Promise.all([tools.command({}), tools.patch({})])'),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const command = testTool('command', {
    lockMode: 'none',
    run: () =>
      Effect.flatten(CommandWaitStarted).pipe(
        Effect.andThen(signal(waiting)),
        Effect.andThen(Effect.never),
      ),
  })

  const events = await runLoop(
    provider,
    Effect.gen(function* () {
      const running = yield* start

      yield* Deferred.await(started)

      yield* Deferred.await(waiting)

      yield* notify('hold')

      yield* signal(release)

      yield* Fiber.join(running)

      return yield* history
    }),
    [patch, command],
  )

  await rm(directory, { recursive: true })

  const finished = (nested: boolean) =>
    events.findIndex(
      (event) => event._tag === 'ToolCallFinished' && (event.nested !== undefined) === nested,
    )

  expect(events[finished(true)]).toMatchObject({ outcome: { _tag: 'Completed' } })
  expect(finished(true)).toBeLessThan(finished(false))
  expect(heard(provider.requestAt(1), 'hold')).toBe(1)
})

test('a notice keeps a staged delegate, then resumes the parked run once', async () => {
  const { started, release } = gates()

  const provider = provide([
    () =>
      pausedAt(
        started,
        release,
        [toolCall('delegate', 'files', { task: 'Count the files.' })],
        [responseEnded('ToolUse')],
      ),
    answer('The worker goes on.'),
    answer('Back to work.'),
  ])

  await runLoop(
    provider,
    Effect.gen(function* () {
      const running = yield* start

      yield* Deferred.await(started)

      yield* notify('hold')

      yield* signal(release)

      yield* Fiber.join(running)

      expect(projectOpenTasks(yield* history)).toHaveLength(1)

      yield* again

      expect(heard(provider.requestAt(1), 'hold')).toBe(1)

      yield* again

      expect(provider.requests).toHaveLength(2)
      expect(projectOpenTasks(yield* history)).toHaveLength(1)

      yield* notify('release')

      yield* again

      expect(heard(provider.requestAt(2), 'release')).toBe(1)
    }),
  )
})

test('a parked run that stopped after it read a notice continues with it', async () => {
  const provider = provide([
    () =>
      Stream.make(
        toolCall('delegate', 'files', { task: 'Count the files.' }),
        responseEnded('ToolUse'),
      ),
    answer('The worker goes on.'),
  ])

  await runLoop(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* Fiber.join(yield* start)

      const fields = { notice: NoticeId.make('hold'), source: lead, text: 'hold' }

      yield* store.appendBatch(thread, [
        { _tag: 'ThreadNoticeQueued', ...fields },
        {
          _tag: 'ThreadNoticeRead',
          runId: provider.requestAt(0).runId,
          ...fields,
          sentAt: null,
        },
      ])

      yield* again

      expect(provider.requests).toHaveLength(2)
      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
      expect(projectOpenTasks(yield* history)).toHaveLength(1)
    }),
  )
})

const earlier = () => Stream.make(assistantText('Earlier work. '.repeat(5000)), responseEnded())

test('a retry after a context overflow leaves the notice for the next request', async () => {
  const { started, release } = gates()

  const overflow = Stream.fromEffect(Effect.andThen(signal(started), Deferred.await(release))).pipe(
    Stream.drain,
    Stream.concat(
      Stream.fail(new ProviderError({ reason: 'ContextOverflow', message: 'Fixture overflow.' })),
    ),
  )

  const provider = provide([
    earlier,
    earlier,
    earlier,
    () => overflow,
    () => Stream.make(exec('step', 'text("done")'), responseEnded('ToolUse')),
    stop,
  ])

  await runLoop(
    provider,
    Effect.gen(function* () {
      for (const _ of [1, 2, 3]) {
        yield* Fiber.join(yield* start)
      }

      const running = yield* start

      yield* Deferred.await(started)

      yield* notify('hold')

      yield* signal(release)

      yield* Fiber.join(running)

      expect(count(yield* history, 'HistoryCompacted')).toBe(1)
      expect(heard(provider.requestAt(4), 'hold')).toBe(0)
      expect(heard(provider.requestAt(5), 'hold')).toBe(1)
    }),
  )
})

test('a notice neither cancels nor answers a question, and arrives with the answer', async () => {
  const { started, release } = gates()

  const question = toolCall('ask', 'choose', {
    questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }],
  })

  const provider = provide([
    () => pausedAt(started, release, [question], [responseEnded('ToolUse')]),
    stop,
  ])

  await runLoop(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const running = yield* start

      yield* Deferred.await(started)

      yield* notify('hold')

      yield* signal(release)

      yield* Fiber.join(running)

      yield* notify('second')

      yield* again

      expect(projectPendingQuestion(yield* history)).toMatchObject({ toolCallId: 'choose' })
      expect(provider.requests).toHaveLength(1)

      yield* loop.submit(thread, 'A', 'Interrupt')

      yield* again

      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
      expect(heard(provider.requestAt(1), 'second')).toBe(1)
    }),
  )
})

test.each(['the failing response streams', 'the retry waits'])(
  'a notice that arrives while %s is in the retried request once',
  async (moment) => {
    const { started, release } = gates()
    const failure = new ProviderError({ reason: 'StreamFailed', message: 'Fixture failed.' })

    const provider = provide([
      () => Stream.concat(pausedAt(started, release, [], []), Stream.fail(failure)),
      stop,
    ])

    await runLoop(
      provider,
      Effect.gen(function* () {
        const running = yield* start
        const early = moment === 'the failing response streams'

        yield* Deferred.await(started)

        yield* Effect.when(notify('hold'), Effect.succeed(early))

        yield* signal(release)

        yield* history.pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: (events) => count(events, 'ResponseRetryScheduled') === 1 }),
        )

        yield* Effect.when(notify('hold'), Effect.succeed(!early))

        yield* TestClock.adjust('2 seconds')

        yield* Fiber.join(running)

        expect(provider.requests).toHaveLength(2)
        expect(heard(provider.requestAt(1), 'hold')).toBe(1)
        expect(count(yield* history, 'ThreadNoticeRead')).toBe(1)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  },
)
