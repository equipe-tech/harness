import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem, Stream } from 'effect'

import {
  exec,
  loopScenario,
  responseEnded,
  scriptedProvider,
  stop,
  stubModel,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { codeModeCatalog, loopCatalog } from './code-mode-tools.ts'
import { TaskDelegation } from './task-delegation.ts'
import { pendingThreadWaits, ThreadCoordination } from './thread-coordination.ts'
import { projectThreadStatus, runIsObserved } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolRegistry } from './tool-registry.ts'

const run = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore

  yield* loop.run(thread)

  return yield* store.read(thread)
})

const submit = Effect.flatMap(AgentLoop, (loop) =>
  loop.submit(thread, 'Ask the client.', 'Interrupt'),
)

const wait = toolCall('wait_thread', 'collect', { request: 'review' })

test('reopens only pending waits after restart without resubmitting work or waking the model early', async () => {
  const calls: Array<string> = []
  let outcome = 'pending'

  const service = ThreadCoordination.of({
    allowed: () => Effect.succeed(true),
    execute: ({ toolCallId }) =>
      Effect.sync(() => {
        calls.push(toolCallId)

        return toolCallId === 'collect' ? outcome : '{"status":"sent"}'
      }),
  })

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('message_thread', 'send', { thread: 'client', text: 'Check API' }),
        toolCall('wait_thread', 'ready', { request: 'earlier' }),
        wait,
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'sender.sqlite')

    const parked = yield* loopScenario(
      provider.layer,
      [],
      submit.pipe(Effect.andThen(run)),
      database,
    )

    const runId = provider.requestAt(0).runId
    const open = [{ runId, toolCallId: ToolCallId.make('collect'), request: 'review' }]

    expect(pendingThreadWaits(parked)).toEqual(open)
    expect(projectThreadStatus(parked, 0, false).status).toBe('Running')
    expect(runIsObserved(parked, false)).toBe(true)
    expect(runIsObserved(parked, false, { runId: RunId.make('replacement') })).toBe(false)

    const resume = loopScenario(provider.layer, [], run, database)
    const stillWaiting = yield* resume

    expect(pendingThreadWaits([...stillWaiting])).toEqual(open)
    expect(stillWaiting).toEqual(parked)
    expect(provider.requests).toHaveLength(1)

    outcome = '{"answer":"matches"}'

    const finished = yield* resume

    expect(calls).toEqual(['send', 'ready', 'collect', 'collect', 'collect'])
    expect(pendingThreadWaits(finished)).toEqual([])
    expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
    expect(provider.requestAt(1).runId).toBe(runId)

    expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      toolCallId: 'collect',
      outcome: { _tag: 'Completed', content: '{"answer":"matches"}' },
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.provide(TaskDelegation.layer()),
    Effect.provideService(ThreadCoordination, service),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

const attempt = () =>
  Stream.make(
    toolCall('start_thread', 'create', { title: 'Client', task: 'Test API', checkout: 'current' }),
    exec('query', 'await tools.threads({query:"API"})'),
    responseEnded('ToolUse'),
  )

test('keeps discovery inside cells and prevents an agent input from inheriting user coordination tools', async () => {
  const provider = scriptedProvider([attempt, stop, attempt, stop])
  const executed: Array<string> = []

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* submit

    yield* loop.submit(
      thread,
      'Forward this',
      'FollowUp',
      InputId.make('received'),
      [],
      undefined,
      undefined,
      [],
      {
        thread: ThreadId.make('other'),
        request: InputId.make('incoming'),
        kind: 'Request',
      },
    )

    return yield* run
  })

  const events = await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    Effect.provideService(ThreadCoordination, {
      allowed: () => Effect.succeed(true),
      execute: (identity, name) =>
        Effect.sync(() => {
          executed.push(identity.nested ? 'cell:' + name : name)

          return '[]'
        }),
    }),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const user = provider.requestAt(0)
  const automatic = provider.requestAt(2)

  expect(user.tools.map(({ name }) => name)).toContain('start_thread')
  expect(user.tools.map(({ name }) => name)).not.toContain('threads')
  expect(automatic.tools.map(({ name }) => name)).not.toContain('start_thread')

  expect(automatic.tools.find(({ name }) => name === 'exec')?.description).not.toContain(
    'tools.threads',
  )

  expect(executed.toSorted()).toEqual(['cell:threads', 'start_thread'])

  expect(
    events.filter((event) => event._tag === 'ToolCallFinished' && event.runId === automatic.runId),
  ).toMatchObject([{ outcome: { _tag: 'Failed' } }, { outcome: { _tag: 'Failed' } }])
})

test('refuses direct and cell calls for workers even with coordination in context', async () => {
  const provider = scriptedProvider([
    () => Stream.make(wait, responseEnded('ToolUse')),
    attempt,
    stop,
  ])

  const calls: Array<string> = []

  const events = await loopScenario(provider.layer, [], submit.pipe(Effect.andThen(run))).pipe(
    Effect.provideService(ThreadCoordination, {
      allowed: () => Effect.succeed(true),
      execute: (_, name) =>
        Effect.sync(() => {
          calls.push(name)

          return '[]'
        }),
    }),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).not.toContain('start_thread')
  expect(provider.requestAt(0).tools.map(({ name }) => name)).not.toContain('wait_thread')
  expect(calls).toEqual([])
  expect(pendingThreadWaits(events)).toEqual([])

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'collect',
    outcome: { _tag: 'Failed' },
  })
})

test('cancelling the sender closes the parked call without cancelling the recipient', async () => {
  const provider = scriptedProvider([() => Stream.make(wait, responseEnded('ToolUse'))])
  const calls: Array<string> = []

  const program = Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* submit

    yield* run

    yield* loop.cancel(thread)

    return yield* run
  })

  const events = await loopScenario(provider.layer, [], program).pipe(
    Effect.provide(TaskDelegation.layer()),
    Effect.provideService(ThreadCoordination, {
      allowed: () => Effect.succeed(true),
      execute: (_, name) =>
        Effect.sync(() => {
          calls.push(name)

          return 'pending'
        }),
    }),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(calls).toEqual(['wait_thread'])
  expect(pendingThreadWaits(events)).toEqual([])

  expect(events.slice(-2)).toMatchObject([
    { _tag: 'ToolCallFinished', toolCallId: 'collect', outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled' },
  ])
})

test('rechecks permission for direct calls, cell calls and waits after tools were advertised', async () => {
  let allowed = true
  const calls: Array<string> = []

  const provider = scriptedProvider([
    () => {
      allowed = false

      return Stream.make(
        toolCall('cancel_thread_request', 'withdraw', { request: 'another' }),
        exec('check', 'await tools.thread_status({threads:["client"]})'),
        wait,
        responseEnded('ToolUse'),
      )
    },
    stop,
  ])

  const events = await loopScenario(provider.layer, [], submit.pipe(Effect.andThen(run))).pipe(
    Effect.provide(TaskDelegation.layer()),
    Effect.provideService(ThreadCoordination, {
      allowed: () => Effect.succeed(allowed),
      execute: (_, name) =>
        Effect.sync(() => {
          calls.push(name)

          return 'pending'
        }),
    }),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('wait_thread')
  expect(provider.requestAt(1).tools.map(({ name }) => name)).not.toContain('wait_thread')
  expect(calls).toEqual([])
  expect(pendingThreadWaits(events)).toEqual([])

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'collect',
    outcome: { _tag: 'Failed' },
  })
})

test('a prebuilt coordinator catalog cannot grant a worker or an ineligible run extra tools', () => {
  const cached = codeModeCatalog([], [stubModel], {
    allowed: () => Effect.succeed(true),
    execute: () => Effect.succeed('pending'),
  })

  const registry = ToolRegistry.make([])

  for (const models of [undefined, [stubModel]]) {
    const base = loopCatalog(registry, {}, models, () => cached)

    expect(base.directTools).toEqual([])
    expect(base.workTools(registry).definitions).toEqual([])
    expect(base.coordinator.map(({ name }) => name)).not.toContain('wait_thread')
  }
})
