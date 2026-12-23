import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  loopLayer,
  responseEnded,
  scriptedProvider,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import type { TaskCheckouts } from './task-checkouts.ts'
import { TaskDelegation } from './task-delegation.ts'
import { projectPendingCalls } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolFailure } from './tool-registry.ts'
import { taskInputId } from './worker-input-id.ts'

const withDelegation = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  checkouts?: TaskCheckouts,
  database?: string,
) =>
  program.pipe(
    Effect.provide(
      loopLayer(provider.layer, [], database).pipe(
        Layer.provide(TaskDelegation.layer(4, checkouts)),
      ),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const recording = () => {
  const snapshots: Array<string> = []
  const finished: Array<readonly [string, boolean, ReadonlyArray<string>]> = []
  const confirmed: Array<ReadonlyArray<string>> = []
  const failures = new Map<string, string>()

  const checkouts = (history: Effect.Effect<ReadonlyArray<string>>): TaskCheckouts => ({
    snapshot: ({ toolCallId }) =>
      Effect.suspend(() => {
        snapshots.push(toolCallId)

        return toolCallId === 'broken'
          ? Effect.fail(new ToolFailure({ message: 'The checkout has unmerged files.' }))
          : Effect.succeed(`base of ${toolCallId}`)
      }),
    describe: () => Effect.succeed('It works in its own worktree /tmp/task.'),
    finish: ({ toolCallId }, partial) =>
      Effect.map(history, (tags) => {
        finished.push([toolCallId, partial, tags])

        const confirm = Effect.map(history, (recorded) => {
          confirmed.push(recorded)
        })

        return { text: `Result of ${toolCallId}.`, confirm }
      }),
    startFailure: ({ toolCallId }) => Effect.sync(() => failures.get(toolCallId)),
  })

  return { snapshots, finished, confirmed, failures, checkouts }
}

const delegate = (
  id: string,
  extra: { readonly isolate?: boolean; readonly name?: string } = { isolate: true },
) => toolCall('delegate', id, { task: `Task ${id}.`, ...extra })

const calls =
  (...events: ReadonlyArray<() => ReturnType<typeof toolCall>>) =>
  () =>
    Stream.make(...events.map((event) => event()), responseEnded('ToolUse'))

const says = (text: string) => () => Stream.make(assistantText(text), responseEnded())

const start = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore

  yield* loop.submit(thread, 'Change the files.', 'Interrupt')

  yield* loop.run(thread)

  return yield* store.read(thread)
})

const runTask = Effect.fnUntraced(function* (worker: ThreadId, call: string) {
  const loop = yield* AgentLoop

  yield* loop.submit(worker, `Task ${call}.`, 'Interrupt', taskInputId(ToolCallId.make(call)))

  yield* loop.run(worker)
})

const workerOf = (call: string) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    const pending = projectPendingCalls(yield* store.read(thread)).find(
      ({ toolCallId }) => toolCallId === call,
    )

    return pending?.worker ?? ThreadId.make('unknown')
  })

const tags = (store: ThreadStore['Service']) =>
  store.read(thread).pipe(
    Effect.map((events) => events.map(({ _tag }) => _tag)),
    Effect.orDie,
  )

test('records a base for each isolated task and fails only the task whose snapshot fails', async () => {
  const port = recording()

  const provider = scriptedProvider([
    calls(
      () => delegate('broken'),
      () => delegate('first'),
      () => delegate('shared', {}),
    ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const events = yield* start

      expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toMatchObject([
        { toolCallId: 'first', isolation: { base: 'base of first' } },
        { toolCallId: 'shared' },
      ])

      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          toolCallId: 'broken',
          outcome: { _tag: 'Failed', message: 'The checkout has unmerged files.' },
        }),
      )

      expect(port.snapshots).toEqual(['broken', 'first'])
      expect(provider.requests).toHaveLength(1)
    }),
    port.checkouts(Effect.succeed([])),
  )
})

test('continues the run when no delegation of a response keeps its snapshot', async () => {
  const port = recording()
  const provider = scriptedProvider([calls(() => delegate('broken')), says('I cannot.')])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const events = yield* start

      expect(provider.requests).toHaveLength(2)
      expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded' })
    }),
    port.checkouts(Effect.succeed([])),
  )
})

test.each([
  ['without a checkout port', { isolate: true }, false, 'Isolated workers are not available here.'],
  [
    'for a read-only worker',
    { isolate: true, name: 'readonly' },
    true,
    'A read-only worker changes no files, so it needs no worktree. Omit isolate, or choose a role that can write.',
  ],
])('refuses isolation %s', async (_name, extra, available, message) => {
  const port = recording()
  const provider = scriptedProvider([calls(() => delegate('first', extra)), says('Understood.')])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const events = yield* start

      expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toEqual([])

      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          outcome: { _tag: 'Failed', message },
        }),
      )

      expect(port.snapshots).toEqual([])
    }),
    available ? port.checkouts(Effect.succeed([])) : undefined,
  )
})

test('saves the result before the task finishes and puts it ahead of the worker text', async () => {
  const port = recording()
  let history: Effect.Effect<ReadonlyArray<string>> = Effect.succeed([])

  const provider = scriptedProvider([
    calls(() => delegate('first')),
    says('Changed one file.'),
    says('Done.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const loop = yield* AgentLoop

      history = tags(store)

      yield* start

      yield* runTask(yield* workerOf('first'), 'first')

      yield* loop.run(thread)

      expect(port.finished).toHaveLength(1)

      const [call, partial, seen] = port.finished[0] ?? []

      expect([call, partial]).toEqual(['first', false])
      expect(seen).toContain('TaskDelegated')
      expect(seen).not.toContain('TaskFinished')
      expect(yield* tags(store)).toContain('TaskFinished')
      expect(port.confirmed).toHaveLength(1)
      expect(port.confirmed[0]).toContain('TaskFinished')

      expect(provider.requestAt(2).messages).toContainEqual(
        expect.objectContaining({
          toolCallId: 'first',
          outcome: {
            _tag: 'Completed',
            content: expect.stringMatching(
              /^Result of first\.\n\nWorker [^ ]+ finished:\n\nChanged one file\.$/u,
            ),
          },
        }),
      )
    }),
    port.checkouts(Effect.suspend(() => history)),
  )
})

test('settles a task that cannot start with one failed result', async () => {
  const port = recording()

  const provider = scriptedProvider([calls(() => delegate('first')), says('It did not start.')])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* start

      port.failures.set('first', 'Git could not create the worktree.')

      yield* loop.run(thread)

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(events.filter(({ _tag }) => _tag === 'TaskFinished')).toHaveLength(1)

      expect(events.filter(({ _tag }) => _tag === 'ToolCallFinished')).toMatchObject([
        {
          toolCallId: 'first',
          outcome: { _tag: 'Failed', message: 'Git could not create the worktree.' },
        },
      ])

      expect(provider.requests).toHaveLength(2)
      expect(port.finished).toEqual([])
    }),
    port.checkouts(Effect.succeed([])),
  )
})

test('keeps isolation for the next task of a worker without a new snapshot, and describes a stopped one', async () => {
  const port = recording()
  let worker = ThreadId.make('unknown')

  const provider = scriptedProvider([
    calls(() => delegate('first')),
    calls(
      () => toolCall('stop_worker', 'stop', { worker }),
      () => toolCall('message_worker', 'again', { worker, text: 'Try again.' }),
    ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* start

      worker = yield* workerOf('first')

      yield* loop.submit(thread, 'Start over.', 'Interrupt')

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toMatchObject([
        { toolCallId: 'first', isolation: { base: 'base of first' } },
        { toolCallId: 'again', worker, isolation: {} },
      ])

      expect(events).toContainEqual(
        expect.objectContaining({
          toolCallId: 'stop',
          outcome: {
            _tag: 'Completed',
            content: `Stop requested for worker ${worker}. Its task is closed. The worker may still finish an operation that is already running. It works in its own worktree /tmp/task.\n\nCall message_worker to give it a new task. It keeps its history.\n\nIt wrote no message for this task.`,
          },
        }),
      )

      expect(port.snapshots).toEqual(['first'])
    }),
    port.checkouts(Effect.succeed([])),
  )
})

test('leaves the reply of an isolated task uncollected in a loop without a checkout port', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-isolation-'))

  const database = join(directory, 'threads.sqlite')

  const port = recording()
  const provider = scriptedProvider([calls(() => delegate('first')), says('Changed one file.')])

  try {
    await withDelegation(
      provider,
      Effect.gen(function* () {
        yield* start

        yield* runTask(yield* workerOf('first'), 'first')
      }),
      port.checkouts(Effect.succeed([])),
      database,
    )

    await withDelegation(
      provider,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const before = yield* store.read(thread)

        yield* loop.run(thread)

        expect(yield* store.read(thread)).toEqual(before)
      }),
      undefined,
      database,
    )

    expect(provider.requests).toHaveLength(2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
