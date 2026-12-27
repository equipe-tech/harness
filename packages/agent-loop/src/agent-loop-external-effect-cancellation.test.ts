import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { InputId, RunId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  exec,
  handle,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  signal,
  stop,
  thread,
  toolCall,
  writeMarker,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ThreadStore } from './thread-store.ts'
import { defineTool } from './tool-registry.ts'
import type { ToolCallIdentity, ToolStop } from './tool-registry.ts'

const inputId = InputId.make('write')
const change = InputId.make('interrupt')
const later = InputId.make('later')

const gatedAppend = (marker: string, when: 'before' | 'after' | 'continue') => {
  const entered = Deferred.makeUnsafe<{ control: ToolStop; call: ToolCallIdentity }>()
  const release = Deferred.makeUnsafe<void>()

  const append = defineTool({
    name: 'append',
    description: 'Append once.',
    lockMode: 'exclusive',
    yieldOnStop: true,
    inputSchema: Schema.Struct({}),
    outputSchema: Schema.String,
    run: (_, call, control) => {
      if (!control) {
        return Effect.die('Missing stop control')
      }

      const commit = control.commit(() => writeMarker(marker))

      const pause = Deferred.succeed(entered, { control, call }).pipe(
        Effect.andThen(Deferred.await(release)),
      )

      if (when === 'continue') {
        return pause.pipe(Effect.andThen(commit), Effect.as('saved'))
      }

      const dispatch =
        when === 'before'
          ? Effect.uninterruptible(pause.pipe(Effect.andThen(commit)))
          : commit.pipe(Effect.andThen(pause))

      return dispatch.pipe(Effect.andThen(control.requested))
    },
  })

  return { append, entered, release }
}

const race = async (action: 'Cancel' | 'Interrupt', when: 'before' | 'after') => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'harness-stop-'))

  const marker = join(directory.path, 'effect')
  const { append, entered, release } = gatedAppend(marker, when)
  const resumed = Deferred.makeUnsafe<void>()

  await writeFile(marker, '')

  const provider = scriptedProvider([
    () =>
      Stream.make(exec('write', 'await tools.append({}).catch(() => null)')).pipe(
        Stream.concat(Stream.never),
      ),
    ({ messages }) =>
      Stream.fromEffect(
        signal(resumed).pipe(
          Effect.map(() => toolCall('wait', 'collect', { cell_id: handle(messages) })),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const observed = await runWithLoop(
    provider.layer,
    [append],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const submit = loop.submit(thread, 'Write.', 'Interrupt', inputId)

      yield* submit

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      const ended = Fiber.join(running).pipe(Effect.andThen(Effect.die('Run ended before stop.')))

      const boundary = yield* Effect.gen(function* () {
        const { control, call } = yield* Effect.raceFirst(Deferred.await(entered), ended)

        const retry = yield* submit
        const atStop = yield* Effect.promise(() => readFile(marker, 'utf8'))

        const stopping = yield* Effect.forkScoped(
          action === 'Cancel'
            ? loop.cancel(thread, call.runId)
            : Effect.asVoid(loop.submit(thread, 'Change.', 'Interrupt', change)),
        )

        const failed = Effect.raceFirst(
          ended,
          Fiber.join(stopping).pipe(Effect.andThen(Effect.never)),
        )

        const reason = yield* Effect.raceFirst(control.requested, failed)
        const stopped = yield* store.read(thread)

        if (action === 'Interrupt') {
          yield* Effect.raceFirst(Deferred.await(resumed), failed)
        }

        const repeat = yield* Effect.forkScoped(submit, { startImmediately: true })

        return { retry, atStop, stopping, reason, stopped, repeat, call }
      }).pipe(Effect.ensuring(signal(release)))

      yield* Fiber.join(boundary.stopping)

      yield* Fiber.join(running)

      const after = yield* Fiber.join(boundary.repeat)

      const { retry, atStop, reason, stopped, call } = boundary

      return { retry, atStop, reason, stopped, call, after, events: yield* store.read(thread) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  return { ...observed, marker: await readFile(marker, 'utf8'), requests: provider.requests.length }
}

const settlement = {
  Cancel: {
    requests: 1,
    cell: 'Interrupted',
    receipts: [{ _tag: 'RunCancelled' }],
  },
  Interrupt: {
    requests: 3,
    cell: 'Completed',
    receipts: [
      { _tag: 'InputQueued', inputId: change },
      { _tag: 'InputAccepted', inputId: change },
      { _tag: 'RunEnded' },
    ],
  },
}

const cancelled = { _tag: 'Cancelled' }
const afterCancel = { _tag: 'Completed', content: 'Cancel' }
const afterInterrupt = { _tag: 'Completed', content: 'Interrupt' }

describe.each([
  { action: 'Cancel', when: 'before', marker: '', outcome: cancelled },
  { action: 'Cancel', when: 'after', marker: 'x', outcome: afterCancel },
  { action: 'Interrupt', when: 'before', marker: '', outcome: cancelled },
  { action: 'Interrupt', when: 'after', marker: 'x', outcome: afterInterrupt },
] as const)('$action $when nested dispatch', ({ action, when, marker, outcome }) => {
  let observed: Awaited<ReturnType<typeof race>>

  beforeAll(async () => {
    observed = await race(action, when)
  }, 35_000)

  test('preserves the effect boundary across input retries', () => {
    const { events, stopped, call } = observed
    const { runId, toolCallId, nested } = call
    const { requests, cell, receipts } = settlement[action]

    expect(observed.reason).toBe(action)
    expect(observed.retry).toBe(inputId)
    expect(observed.after).toBe(inputId)
    expect(observed.atStop).toBe(marker)
    expect(observed.marker).toBe(marker)
    expect(observed.requests).toBe(requests)

    expect(stopped.slice(0, 7)).toMatchObject([
      { _tag: 'InputQueued', inputId },
      { _tag: 'InputAccepted', inputId, runId },
      { _tag: 'ItemCompleted', runId, item: { toolCallId: 'write' } },
      { _tag: 'ToolCallStarted', runId, toolCallId: 'write' },
      { _tag: 'CellStarted', runId, cellId: nested?.cellId },
      { _tag: 'ToolCallStarted', runId, toolCallId, nested: { ...nested, name: 'append' } },
      receipts[0],
    ])

    expect(
      events.slice(6).filter(({ _tag }) => _tag.startsWith('Input') || _tag.startsWith('Run')),
    ).toMatchObject(receipts)

    expect(
      events.filter(
        (event) =>
          event._tag === 'CellEnded' || (event._tag === 'ToolCallFinished' && event.nested),
      ),
    ).toMatchObject([
      { _tag: 'ToolCallFinished', runId, toolCallId, nested, outcome },
      { _tag: 'CellEnded', runId, cellId: nested?.cellId, status: cell },
    ])
  })
})

const continueAppend = async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'harness-continue-'))

  const marker = join(directory.path, 'effect')
  const { append, entered, release } = gatedAppend(marker, 'continue')

  await writeFile(marker, '')

  const provider = scriptedProvider([
    () => Stream.make(exec('write', 'await tools.append({})'), responseEnded('ToolUse')),
    stop,
    stop,
  ])

  const observed = await runWithLoop(
    provider.layer,
    [append],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const submit = loop.submit(thread, 'Write.', 'Interrupt', inputId)

      yield* submit

      const running = yield* Effect.forkScoped(loop.run(thread))

      const pending = yield* Effect.gen(function* () {
        const { call } = yield* Effect.raceFirst(
          Deferred.await(entered),
          Fiber.join(running).pipe(Effect.andThen(Effect.die('Run ended before dispatch.'))),
        )

        yield* loop.cancel(thread, RunId.make('obsolete'))

        const retry = yield* submit
        const followUp = yield* loop.submit(thread, 'Later.', 'FollowUp', later)

        return { call, retry, followUp }
      }).pipe(Effect.ensuring(signal(release)))

      yield* Fiber.join(running)

      return { ...pending, events: yield* store.read(thread) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  return { ...observed, provider, marker: await readFile(marker, 'utf8') }
}

describe('a stale cancel, a retry and a follow-up', () => {
  let observed: Awaited<ReturnType<typeof continueAppend>>

  beforeAll(async () => {
    observed = await continueAppend()
  }, 35_000)

  test('leave the pending append authorized', () => {
    const { call, retry, followUp, events, provider, marker } = observed

    expect([retry, followUp]).toEqual([inputId, later])

    expect(marker).toBe('x')

    expect(provider.requests).toHaveLength(3)

    const { runId } = call
    const next = provider.requestAt(2)

    expect(next.runId).not.toBe(runId)
    expect(next.messages.at(-1)).toMatchObject({ _tag: 'UserMessage', text: 'Later.' })
    expect(provider.requestAt(1).runId).toBe(runId)

    expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      toolCallId: 'write',
      outcome: { _tag: 'Completed', content: 'Script completed.\nsaved' },
    })

    expect(
      events.filter(
        (event) =>
          event._tag === 'InputAccepted' ||
          event._tag === 'RunCancelled' ||
          event._tag === 'RunEnded' ||
          event._tag === 'ToolCallFinished',
      ),
    ).toMatchObject([
      { _tag: 'InputAccepted', inputId, runId },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: call.toolCallId,
        outcome: { _tag: 'Completed', content: 'saved' },
      },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: 'write',
        cellDelivery: { status: 'Collected' },
      },
      { _tag: 'RunEnded', runId },
      { _tag: 'InputAccepted', inputId: later, runId: next.runId },
      { _tag: 'RunEnded', runId: next.runId },
    ])
  })
})
