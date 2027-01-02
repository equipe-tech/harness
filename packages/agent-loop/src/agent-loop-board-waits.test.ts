import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { CellId, InputId, ResponseId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Layer, Stream } from 'effect'

import {
  calls,
  exec,
  loopLayer,
  runAndRead,
  runWithDelegation,
  savedRun,
  scriptedProvider,
  stop,
  submitAndRead,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ModelProvider, ProviderError } from './model-provider.ts'
import { roomScenario } from './room-posts.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { outcome } from './thread-events.test-utils.ts'
import { recoveryEvents } from './thread-projections.ts'
import { projectThreadStatus, runIsObserved } from './thread-status.ts'
import { ThreadStore, workspaceWaitSequences } from './thread-store.ts'
import { ToolFailure } from './tool-registry.ts'

const wait = () => toolCall('wait_board', 'wait', { until: 'Help', task: 'parser' })
const readyWait = (id: string) => toolCall('wait_board', id, { until: 'Ready' })
const work = 'Fix the parser.'
const request = InputId.make('invitation:parser')
const toolCallId = ToolCallId.make('wait')
const responseId = ResponseId.make('response')

const interrupted =
  '{"interrupted":"The user sent a message, so this wait ended without a signal."}'

const signal = 'Ready. Read the Board again before claiming work.'

const invitation = {
  kind: 'Request',
  request,
  thread: ThreadId.make('origin'),
  invitation: ObjectiveId.make('imports'),
} as const

const parked: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    inputId: request,
    origin: invitation,
    delivery: 'FollowUp',
    text: work,
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: request, runId: savedRun },
  {
    _tag: 'ItemCompleted',
    runId: savedRun,
    responseId,
    item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: { until: 'Ready' } },
  },
  { _tag: 'ToolCallStarted', runId: savedRun, toolCallId, boardWait: { until: 'Ready' } },
  {
    _tag: 'ResponseEnded',
    runId: savedRun,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  },
]

const board = (methods: Partial<ThreadCoordination['Service']> = {}) =>
  Layer.merge(
    TaskDelegation.layer(),
    Layer.succeed(ThreadCoordination, {
      allowed: () => Effect.succeed('Board'),
      canResumeInvitation: () => Effect.succeed(true),
      confirmBoardWake: () => Effect.succeed(true),
      execute: () => Effect.die('Unexpected coordination call'),
      parkBoard: () => Effect.die('Unexpected parking'),
      resumeBoard: () => Effect.die('Unexpected wake'),
      ...methods,
    }),
  )

const restore = Effect.flatMap(ThreadStore, (store) => store.appendBatch(thread, parked))

test.each(['Full', 'Notices'])(
  'an isolated %s Board wait releases the session, parks and resumes the same run only on a saved reply',
  async (scope) => {
    const provider = scriptedProvider([calls(wait), stop])
    const actions: Array<string> = []
    let ready = false

    const layer = Layer.effect(
      ModelProvider,
      Effect.map(ModelProvider, (service) => ({
        ...service,
        releaseSession: () =>
          Effect.sync(() => {
            actions.push('release')
          }),
      })),
    ).pipe(Layer.provide(provider.layer))

    await roomScenario((_, store) => {
      const coordination = board({
        parkBoard: ({ threadId, runId, toolCallId }, boardWait, end) => {
          actions.push('park')

          return store
            .appendBatch(threadId, [{ _tag: 'ToolCallStarted', runId, toolCallId, boardWait }, end])
            .pipe(Effect.asVoid, Effect.orDie)
        },
        resumeBoard: ({ threadId, runId, toolCallId }) => {
          actions.push('resume')

          return ready
            ? store
                .append(threadId, {
                  _tag: 'ToolCallFinished',
                  runId,
                  toolCallId,
                  outcome: { _tag: 'Completed', content: signal },
                })
                .pipe(Effect.as(true), Effect.orDie)
            : Effect.succeed(false)
        },
      })

      return Effect.gen(function* () {
        const loop = yield* AgentLoop
        const peer = scope === 'Notices'
        const inputId = peer ? request : InputId.make('plan')

        yield* loop.submit(
          thread,
          work,
          'FollowUp',
          inputId,
          [],
          undefined,
          undefined,
          [],
          peer ? invitation : undefined,
        )

        yield* loop.run(thread, peer ? { agent: [request] } : 'NonAgent')

        const events = yield* store.read(thread)
        const { runId, tools } = provider.requestAt(0)
        const names = tools.map(({ name }) => name)

        expect(names).toContain('wait_board')
        expect(actions).toEqual(['release', 'park'])

        expect(
          events.filter(
            (event) => event._tag === 'ToolCallStarted' || event._tag === 'ResponseEnded',
          ),
        ).toMatchObject([
          {
            _tag: 'ToolCallStarted',
            runId,
            toolCallId: 'wait',
            boardWait: { until: 'Help', task: 'parser' },
          },
          { _tag: 'ResponseEnded', runId, decision: 'Continue' },
        ])

        expect(recoveryEvents(events)).toEqual([])
        expect(runIsObserved(events, false)).toBe(false)
        expect(projectThreadStatus(events, 0, false)).toMatchObject({ status: 'Running', runId })
        expect(yield* runAndRead).toEqual(events)
        expect(provider.requests).toHaveLength(1)
        expect(actions).toEqual(['release', 'park', 'resume'])

        ready = true

        const finished = yield* runAndRead
        const resumed = provider.requestAt(1)

        expect(resumed.runId).toBe(runId)
        expect(resumed.tools.map(({ name }) => name)).toEqual(names)

        expect(resumed.messages.at(-1)).toMatchObject({
          toolCallId: 'wait',
          outcome: { _tag: 'Completed', content: signal },
        })

        expect(
          finished.filter(
            ({ _tag }) => _tag === 'InputQueued' || _tag === 'InputAccepted' || _tag === 'RunEnded',
          ),
        ).toMatchObject([
          { _tag: 'InputQueued', inputId },
          { _tag: 'InputAccepted', inputId, runId },
          { _tag: 'RunEnded', runId },
        ])
      }).pipe(
        Effect.provide(
          loopLayer(layer, [], Layer.succeed(ThreadStore, store)).pipe(Layer.provide(coordination)),
        ),
      )
    })
  },
)

test.each([true, false])(
  'workspace status retains only a live marked wait through unrelated tool replies (indexed: %s)',
  async (indexed) => {
    await roomScenario((sql, store) =>
      Effect.gen(function* () {
        yield* store.appendBatch(thread, parked)

        const result = {
          _tag: 'ToolCallFinished',
          runId: savedRun,
          toolCallId,
          outcome: { _tag: 'Completed', content: signal },
        } as const

        yield* store.append(thread, { ...result, nested: { cellId: CellId.make('cell'), line: 1 } })

        const sequences = sql`SELECT t.sequence FROM thread_events t WHERE t.thread_id = ${thread}
        AND t.sequence IN (${workspaceWaitSequences(sql, sql`t.thread_id`, sql`0`, indexed)})`

        expect(yield* sequences).toEqual([{ sequence: 4 }])

        yield* store.append(thread, result)

        expect(yield* sequences).toEqual([])
      }),
    )
  },
)

test.each([
  { delivery: 'Interrupt', id: 'private' },
  { delivery: 'FollowUp', id: 'private' },
  { delivery: 'Interrupt', id: 'room:post' },
] as const)(
  'the user $delivery $id ends an invited Board wait and joins its run even with planning disabled',
  async ({ delivery, id }) => {
    const provider = scriptedProvider([stop])
    const privateId = InputId.make(id)

    const events = await runWithDelegation(
      provider,
      TaskDelegation.layer(),
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* restore

        yield* loop.submit(thread, 'Private request.', delivery, privateId)

        return yield* runAndRead
      }),
    )

    expect(events.slice(6, 8)).toMatchObject([
      {
        _tag: 'ToolCallFinished',
        runId: savedRun,
        toolCallId,
        outcome: { _tag: 'Completed', content: interrupted },
      },
      { _tag: 'InputAccepted', inputId: privateId, runId: savedRun },
    ])

    expect(events.filter(({ _tag }) => _tag === 'InputAccepted')).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: savedRun })
    expect(provider.requests).toMatchObject([{ runId: savedRun }])

    const last = provider.requestAt(0).messages.at(-1)

    expect(last).toMatchObject({ _tag: 'UserMessage', text: 'Private request.' })
  },
)

test('an outcome of another thread cannot end a parked Board wait', async () => {
  const provider = scriptedProvider([stop])

  const events = await runWithDelegation(
    provider,
    board(),
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* restore

      yield* loop.submit(
        thread,
        'Other',
        'FollowUp',
        InputId.make('other'),
        [],
        undefined,
        undefined,
        [],
        { thread: invitation.thread, request, kind: 'Outcome' },
      )

      return yield* runAndRead
    }),
  )

  expect(provider.requests).toHaveLength(0)
  expect(outcome(events, 'wait')).toBeUndefined()

  expect(projectThreadStatus(events, 0, false)).toMatchObject({
    status: 'Running',
    runId: savedRun,
  })
})

test('an empty continuation cannot invalidate a parked Board wait', async () => {
  await runWithDelegation(
    scriptedProvider([]),
    board(),
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const before = yield* restore

      const result = yield* Effect.flip(loop.requestContinuation(thread, InputId.make('retry')))

      expect(result._tag).toBe('ContinuationRejected')
      expect(yield* store.read(thread)).toEqual(before)
    }),
  )
})

test('a lost Board wait closes without granting the model another turn', async () => {
  const provider = scriptedProvider([stop])

  const events = await runWithDelegation(
    provider,
    board({
      canResumeInvitation: () => Effect.succeed(false),
      resumeBoard: () => Effect.fail(new ToolFailure({ message: 'Lost wait' })),
    }),
    restore.pipe(Effect.andThen(runAndRead)),
  )

  expect(provider.requests).toHaveLength(0)

  expect(events.slice(5)).toMatchObject([
    { _tag: 'ToolCallFinished', toolCallId, outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled', runId: savedRun },
  ])
})

test('stopping after restart cancels a marked call once rather than interrupting it as an ordinary tool', async () => {
  const provider = scriptedProvider([])

  const events = await runWithDelegation(
    provider,
    board(),
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* restore

      yield* loop.cancel(thread, savedRun)

      return yield* runAndRead
    }),
  )

  expect(events.slice(5)).toMatchObject([
    { _tag: 'ToolCallFinished', toolCallId, outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled', runId: savedRun },
  ])
})

test('a refused registration, invalid condition and siblings never create a wait or start later work', async () => {
  const registrations: Array<string> = []

  const provider = scriptedProvider([
    calls(() => readyWait('refused')),
    calls(() => toolCall('wait_board', 'forged', { until: 'Ready', objective: 'other' })),
    calls(
      () => readyWait('early'),
      () => exec('write', 'store("write",1)'),
      () => toolCall('delegate', 'worker', { task: 'Write.' }),
    ),
    calls(
      () => exec('nested', 'text(typeof tools.wait_board)'),
      () => readyWait('late'),
    ),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    board({
      parkBoard: ({ toolCallId }) => {
        registrations.push(toolCallId)

        return Effect.fail(new ToolFailure({ message: 'Unavailable' }))
      },
    }),
    submitAndRead(work),
    [testTool('wait_board', { lockMode: 'none', run: () => Effect.die('Unexpected nested call') })],
  )

  expect(registrations).toEqual(['refused'])

  expect(
    events.filter(
      (event) =>
        event._tag === 'TaskDelegated' ||
        (event._tag === 'ToolCallStarted' && event.toolCallId !== 'nested'),
    ),
  ).toEqual([])

  expect(events.filter(({ _tag }) => _tag === 'ResponseEnded')).toHaveLength(5)

  expect(outcome(events, 'nested')).toMatchObject({
    _tag: 'Completed',
    content: 'Script completed.\nundefined',
  })

  for (const id of ['refused', 'forged', 'early', 'write', 'worker', 'late']) {
    expect(outcome(events, id)).toMatchObject({ _tag: 'Failed' })
  }
})

test('a provider failure after closing the wait item fails without registering', async () => {
  const failure = new ProviderError({ reason: 'InvalidRequest', message: 'Rejected' })

  const provider = scriptedProvider([
    () => Stream.make(wait()).pipe(Stream.concat(Stream.fail(failure))),
  ])

  const events = await runWithDelegation(
    provider,
    board(),
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* Effect.flip(submitAndRead(work))

      return yield* store.read(thread)
    }),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('wait_board')

  expect(
    events.filter(({ _tag }) => _tag === 'ToolCallStarted' || _tag === 'ResponseEnded'),
  ).toEqual([])

  expect(outcome(events, 'wait')).toMatchObject({ _tag: 'Failed' })
  expect(events.at(-1)).toMatchObject({ _tag: 'RunPaused', reason: 'InvalidRequest' })
})

test('a live command blocks a Board wait until the command has settled', async () => {
  const provider = scriptedProvider([calls(wait), stop])
  const released: Array<string> = []

  const layer = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (service) => ({
      ...service,
      releaseSession: ({ threadId }) =>
        Effect.sync(() => {
          released.push(threadId)
        }),
    })),
  ).pipe(Layer.provide(provider.layer))

  const events = await runWithDelegation(
    { ...provider, layer },
    board(),
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* store.append(thread, { _tag: 'CommandSessionOpened', runId: savedRun, sessionId: 1 })

      return yield* submitAndRead(work)
    }),
  )

  expect(provider.requestAt(0).tools.map(({ name }) => name)).toContain('wait_board')
  expect(released).toEqual([])
  expect(outcome(events, 'wait')).toMatchObject({ _tag: 'Failed' })
  expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded' })
})
