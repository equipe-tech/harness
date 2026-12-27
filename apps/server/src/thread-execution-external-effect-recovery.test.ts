import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  signal,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  crashDirectory,
  crashProcess,
} from '../../../packages/agent-loop/src/process-crash.test-utils.ts'
import { run, threadProjectAt } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import {
  appendCall,
  appendingServer,
  appendRequest,
  durablePrefix,
} from './thread-execution-external-effect-recovery.fixture.ts'

const crashProject = Effect.flatMap(crashDirectory, threadProjectAt)

const crash = (database: string, id: ThreadId, boundary: string) =>
  crashProcess(
    join(import.meta.dir, 'thread-execution-external-effect-recovery.fixture.ts'),
    database,
    id,
    boundary,
  )

const workspaceTail = (database: string, id: ThreadId) => {
  using db = new Database(database, { readonly: true })

  return db.query('SELECT last_sequence FROM thread_workspace_state WHERE thread_id = ?').values(id)
}

const loseReply = Effect.fnUntraced(function* (
  boundary: 'InputQueued' | 'InputAccepted' | 'ItemCompleted' | 'ToolCallStarted',
) {
  const { fs, database, id } = yield* crashProject
  const child = yield* crash(database, id, boundary)
  const prefix = durablePrefix(database, id)
  const tail = workspaceTail(database, id)
  const atRequest: Array<ReturnType<typeof durablePrefix>> = []

  const provider = scriptedProvider([
    () => {
      atRequest.push(durablePrefix(database, id))

      return stop()
    },
  ])

  const marker = fs.exists(database + '.log')
  const dispatched = yield* marker

  return yield* Effect.gen(function* () {
    const execution = yield* appendingServer(database, provider)
    const request = appendRequest(id)
    const retry = yield* execution.submit(request)
    const busy = execution.agentBusy(id)
    const calls = provider.requests.length
    const follow = execution.follow({ id, after: 0, resume: boundary !== 'InputQueued' })
    const replay = yield* Stream.runCollect(follow)
    const repeated = yield* execution.submit(request)

    return {
      child,
      prefix,
      tail,
      atRequest,
      dispatched,
      retry,
      busy,
      calls,
      replay,
      repeated,
      provider,
      events: yield* savedEvents(database, id),
      after: yield* marker,
    }
  }).pipe(Effect.scoped, Effect.provide(residentDatabaseWorkers(database)))
})

const recover = Effect.gen(function* () {
  const { fs, database, id } = yield* crashProject
  const killed = yield* crash(database, id, 'Effect')
  const wal = yield* fs.stat(`${database}-wal`)
  const tailAtCrash = workspaceTail(database, id)
  const marker = fs.readFileString(`${database}.log`)
  const atCrash = yield* marker
  const entered = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const provider = scriptedProvider([
    () =>
      Stream.fromEffect(
        signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.as(appendCall)),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const request = appendRequest(id)

  const restarted = yield* Effect.gen(function* () {
    const execution = yield* appendingServer(database, provider)
    const retry = execution.submit(request)
    const prefix = yield* savedEvents(database, id)
    const before = yield* retry
    const busy = execution.agentBusy(id)
    const calls = provider.requests.length
    const follow = execution.follow({ id, after: 6, resume: true })
    const continuing = yield* Effect.forkChild(Stream.runCollect(follow))

    yield* Effect.raceFirst(
      Deferred.await(entered),
      Fiber.join(continuing).pipe(
        Effect.andThen(Effect.die('Follow ended before the provider request.')),
      ),
    )

    const atRequest = yield* savedEvents(database, id)
    const during = yield* retry

    yield* signal(release)

    const paused = yield* Fiber.join(continuing)
    const resumed = yield* Stream.runCollect(execution.follow({ id, after: 10, resume: true }))
    const after = yield* retry

    return { before, during, after, prefix, busy, calls, atRequest, tail: [...paused, ...resumed] }
  }).pipe(Effect.scoped, Effect.provide(residentDatabaseWorkers(database)))

  return {
    ...restarted,
    killed,
    tailAtCrash,
    wal: wal.size,
    atCrash,
    provider,
    events: yield* savedEvents(database, id),
    marker: yield* marker,
  }
})

const queued = { sequence: 1, _tag: 'InputQueued', inputId: 'append', text: 'Write once.' }

const queuedPrefix = [[1, 'InputQueued']]
const acceptedPrefix = [...queuedPrefix, [2, 'InputAccepted']]

describe.each([
  { phase: 'InputQueued', published: 0, prefix: queuedPrefix, handoff: 2, beforeResume: undefined },
  {
    phase: 'InputAccepted',
    published: 1,
    prefix: acceptedPrefix,
    handoff: undefined,
    beforeResume: { busy: false, calls: 0 },
  },
] as const)(
  'after SIGKILL with the $phase reply lost',
  ({ phase, published, prefix, handoff, beforeResume }) => {
    let observed: Effect.Success<ReturnType<typeof loseReply>>

    beforeAll(async () => {
      observed = await run(loseReply(phase))
    }, 35_000)

    test('a duplicate send keeps one input and one run', () => {
      const { child, provider, events, retry, repeated, replay } = observed

      expect(child).toEqual({
        signal: 'SIGKILL',
        reports: [{ published, draft: null, requests: 0 }],
      })

      expect(observed.prefix).toEqual(prefix)
      expect(observed.tail).toEqual([[prefix.length]])
      expect([retry, repeated]).toEqual([InputId.make('append'), InputId.make('append')])
      expect(provider.requests).toHaveLength(1)

      const { runId, firstAcceptedSequence } = provider.requestAt(0)

      expect(firstAcceptedSequence).toBe(handoff)
      expect(observed.atRequest).toEqual([acceptedPrefix])

      const idle =
        phase === 'InputAccepted' ? { busy: observed.busy, calls: observed.calls } : undefined

      expect(idle).toEqual(beforeResume)

      expect(events).toMatchObject([
        queued,
        { sequence: 2, _tag: 'InputAccepted', inputId: 'append', runId },
        { sequence: 3, _tag: 'ResponseEnded', decision: 'End', runId },
        { sequence: 4, _tag: 'RunEnded', runId },
      ])

      expect(replay).toEqual(events.map((event) => ({ _tag: 'EventAppended', event })))
    })
  },
)

const closedPrefix = [...acceptedPrefix, [3, 'ItemCompleted']]
const startedPrefix = [...closedPrefix, [4, 'ToolCallStarted']]

describe.each([
  {
    phase: 'ItemCompleted',
    published: 2,
    prefix: closedPrefix,
    started: [],
    outcome: { _tag: 'NotRunAfterRestart' },
  },
  {
    phase: 'ToolCallStarted',
    published: 3,
    prefix: startedPrefix,
    started: [{ sequence: 4, _tag: 'ToolCallStarted', toolCallId: 'write' }],
    outcome: { _tag: 'InterruptedByRestart' },
  },
] as const)(
  'after SIGKILL before the $phase reply',
  ({ phase, published, prefix, started, outcome }) => {
    let observed: Effect.Success<ReturnType<typeof loseReply>>

    beforeAll(async () => {
      observed = await run(loseReply(phase))
    }, 35_000)

    test(`restart reports ${outcome._tag} without dispatch`, () => {
      const { child, dispatched, after, busy, calls, provider, events, replay } = observed

      expect(child).toEqual({
        signal: 'SIGKILL',
        reports: [{ published, draft: 'unfinished', requests: 1 }],
      })

      expect([observed.retry, observed.repeated]).toEqual([
        InputId.make('append'),
        InputId.make('append'),
      ])

      expect(observed.prefix).toEqual(prefix)
      expect(observed.tail).toEqual([[prefix.length]])
      expect([dispatched, after, busy, calls]).toEqual([false, false, false, 0])
      expect(provider.requests).toHaveLength(1)

      const { runId, messages } = provider.requestAt(0)
      const sequence = prefix.length + 1

      expect(observed.atRequest).toEqual([[...prefix, [sequence, 'ToolCallFinished']]])

      expect(events).toMatchObject([
        queued,
        { sequence: 2, _tag: 'InputAccepted', inputId: 'append', runId },
        { sequence: 3, _tag: 'ItemCompleted', runId, item: { name: 'exec', toolCallId: 'write' } },
        ...started.map((event) => ({ ...event, runId })),
        { sequence, _tag: 'ToolCallFinished', runId, toolCallId: 'write', outcome },
        { sequence: sequence + 1, _tag: 'ResponseEnded', decision: 'End', runId },
        { sequence: sequence + 2, _tag: 'RunEnded', runId },
      ])

      expect(messages).toMatchObject([
        { _tag: 'UserMessage', text: 'Write once.' },
        { _tag: 'ModelResponse', items: [{ _tag: 'ToolCall', toolCallId: 'write' }] },
        { _tag: 'ToolResult', toolCallId: 'write', outcome },
      ])

      expect(replay).toEqual(events.map((event) => ({ _tag: 'EventAppended', event })))
    })
  },
)

describe('after SIGKILL with an external effect but no result', () => {
  let observed: Effect.Success<typeof recover>

  beforeAll(async () => {
    observed = await run(recover)
  }, 35_000)

  test('neither retrying the input nor repeating the call reissues a nested append', () => {
    const { provider, events, atCrash, atRequest, prefix, tail } = observed
    const { runId, messages } = provider.requestAt(0)
    const cellId = prefix.find((event) => event._tag === 'CellStarted')?.cellId
    const toolCallId = prefix.findLast((event) => event._tag === 'ToolCallStarted')?.toolCallId
    const interrupted = { _tag: 'InterruptedByRestart' }

    expect(observed.killed.signal).toBe('SIGKILL')
    expect(observed.wal).toBeGreaterThan(0n)
    expect(observed.tailAtCrash).toEqual([[6]])

    expect(atCrash).toBe(
      JSON.stringify({
        runId,
        toolCallId,
        cellId,
        published: 6,
        starts: [
          [4, runId, 'write', null],
          [6, runId, toolCallId, cellId],
        ],
      }),
    )

    expect(observed.marker).toBe(atCrash)

    const inputId = InputId.make('append')

    expect([observed.before, observed.during, observed.after]).toEqual([inputId, inputId, inputId])
    expect(observed.busy).toBe(false)
    expect(observed.calls).toBe(0)
    expect(provider.requests.map((request) => request.runId)).toEqual([runId, runId])

    expect(events).toMatchObject([
      { sequence: 1, _tag: 'InputQueued', inputId, text: 'Write once.' },
      { sequence: 2, _tag: 'InputAccepted', inputId, runId },
      {
        sequence: 3,
        _tag: 'ItemCompleted',
        runId,
        item: { name: 'exec', toolCallId: 'write', arguments: { code: 'await tools.append({})' } },
      },
      { sequence: 4, _tag: 'ToolCallStarted', runId, toolCallId: 'write' },
      { sequence: 5, _tag: 'CellStarted', runId, toolCallId: 'write', cellId },
      {
        sequence: 6,
        _tag: 'ToolCallStarted',
        runId,
        toolCallId,
        nested: { name: 'append', cellId, line: 1, arguments: {} },
      },
      { sequence: 7, _tag: 'ToolCallFinished', runId, toolCallId: 'write', outcome: interrupted },
      {
        sequence: 8,
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        nested: { cellId, line: 1 },
        outcome: interrupted,
      },
      { sequence: 9, _tag: 'CellEnded', runId, cellId, status: 'InterruptedByRestart' },
      { sequence: 10, _tag: 'RunPaused', runId, reason: 'DuplicateToolCall' },
      { sequence: 11, _tag: 'ResponseEnded', runId, decision: 'End' },
      { sequence: 12, _tag: 'RunEnded', runId },
    ])

    expect(prefix).toEqual(events.slice(0, 6))
    expect(atRequest).toEqual(events.slice(0, 9))
    expect(tail).toEqual(events.slice(6).map((event) => ({ _tag: 'EventAppended', event })))

    expect(messages).toMatchObject([
      { _tag: 'UserMessage', text: 'Write once.' },
      { _tag: 'ModelResponse', items: [{ _tag: 'ToolCall', toolCallId: 'write' }] },
      { _tag: 'ToolResult', toolCallId: 'write', outcome: interrupted },
      { _tag: 'RunNote' },
    ])
  })
})
