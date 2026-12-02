import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { runWithLoop, scriptedProvider, stop, thread, writeMarker } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ThreadStore } from './thread-store.ts'

const withDatabase = async <A>(
  scenario: (database: string, marker: string) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-loop-'))

  try {
    return await scenario(join(directory, 'thread.sqlite'), join(directory, 'marker'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('delivers input queued before restart exactly once', async () => {
  const observed = await withDatabase(async (database) => {
    const before = scriptedProvider([])

    const queued = await runWithLoop(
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

    const events = await runWithLoop(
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
      sequence: 1,
      inputId: observed.queued.inputId,
      delivery: 'Interrupt',
      text: 'queued before restart',
    },
  ])

  expect(observed.events).toMatchObject([
    { _tag: 'InputQueued', sequence: 1 },
    { _tag: 'InputAccepted', sequence: 2, inputId: observed.queued.inputId },
    { _tag: 'RunEnded', sequence: 3 },
  ])

  expect(observed.requests.map((request) => request.messages)).toEqual([
    [{ _tag: 'UserMessage', text: 'queued before restart' }],
  ])
})

const crashChild = async (database: string, marker: string) => {
  const fixture = fileURLToPath(new URL('./agent-loop-crash.fixture.ts', import.meta.url))

  const child = Bun.spawn([process.execPath, fixture, database, marker], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  })

  const output = child.stdout.getReader()

  try {
    const ready = await Effect.runPromise(
      Effect.promise(() => output.read()).pipe(Effect.timeout('2 seconds')),
    )

    if (ready.done || new TextDecoder().decode(ready.value) !== '!') {
      throw new Error('The child exited before the tool wrote its marker')
    }

    const beforeKill = await readFile(marker, 'utf8')

    child.kill('SIGKILL')

    await child.exited

    return { beforeKill, signal: child.signalCode }
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
    }

    await child.exited

    await output.cancel()
  }
}

const recoverAfterCrash = () =>
  withDatabase(async (database, marker) => {
    const crashed = await crashChild(database, marker)

    const beforeRestart = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const events = yield* store.read(thread)

        const closed = events.find((event) => event._tag === 'ItemCompleted')

        if (closed?.item._tag !== 'ToolCall') {
          return yield* Effect.die(new Error('The crash fixture did not commit a closed call'))
        }

        yield* store.append(thread, {
          _tag: 'ItemCompleted',
          runId: closed.runId,
          responseId: closed.responseId,
          item: {
            _tag: 'ToolCall',
            toolCallId: ToolCallId.make('not-started'),
            name: 'write-marker',
            arguments: null,
          },
        })

        return yield* store.read(thread)
      }).pipe(Effect.provide(ThreadStore.sqlite(database))),
    )

    const provider = scriptedProvider([stop])

    const tools = [
      {
        name: 'write-marker',
        parallel: false,
        run: () => writeMarker(marker).pipe(Effect.as('wrote marker')),
      },
    ]

    const recovered = await runWithLoop(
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

    const markerAfterRecovery = await readFile(marker, 'utf8')

    const thirdProvider = scriptedProvider([])

    const third = await runWithLoop(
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

  test('retires started and unstarted calls after SIGKILL without running them again', () => {
    expect(observed.crashed).toEqual({ beforeKill: 'x', signal: 'SIGKILL' })

    expect(
      observed.beforeRestart
        .filter((event) => event._tag === 'ToolCallStarted')
        .map((event) => String(event.toolCallId)),
    ).toEqual(['started'])

    expect(observed.beforeRestart.filter((event) => event._tag === 'ToolCallFinished')).toEqual([])

    expect(observed.recovered.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
      { toolCallId: ToolCallId.make('started'), outcome: { _tag: 'InterruptedByRestart' } },
      { toolCallId: ToolCallId.make('not-started'), outcome: { _tag: 'NotRunAfterRestart' } },
    ])

    expect(observed.markerAfterRecovery).toBe('x')
    expect(observed.requests).toHaveLength(1)

    expect(
      observed.requests[0]?.messages.filter((message) => message._tag === 'ToolResult'),
    ).toEqual([
      {
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('started'),
        outcome: { _tag: 'InterruptedByRestart' },
      },
      {
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('not-started'),
        outcome: { _tag: 'NotRunAfterRestart' },
      },
    ])
  })

  test('appends no recovery events on a third loop instance', () => {
    expect(observed.third.result._tag).toBe('Success')
    expect(observed.third.events).toEqual(observed.recovered)
    expect(observed.thirdRequests).toEqual([])
  })
})
