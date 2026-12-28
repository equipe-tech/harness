import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { readHeldWaits, savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Deferred, Effect, FileSystem, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  assistantText,
  exec,
  hold,
  responseEnded,
  scriptedProvider,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { checkCompletion } from '../../../packages/thread-runtime/src/thread-completion.ts'
import { makeBackgroundCompletions } from './background-completions.ts'
import { continuableWaits } from './continuable-waits.ts'
import {
  appendEvents,
  createThread,
  pollUntil,
  reply,
  resultOf,
  run,
  startedInput,
  submitWhenParked,
  tagged,
} from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
import { makeThreadChanges } from './thread-changes.ts'
import {
  ended,
  fromPeer,
  peerCancels,
  queuedOutcome,
  sent,
  startedTests,
  userStops,
} from './thread-requests.events.fixture.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

type Turn = (request: ModelRequest) => Stream.Stream<ProviderEvent>

const script =
  (code: string): Turn =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(exec('wait', code), responseEnded('ToolUse'))

const send =
  (thread: ThreadId, notify = false): Turn =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(
      toolCall('message_thread', 'send', { thread, text: 'Look at this.', notify }),
      responseEnded('ToolUse'),
    )

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.fromJsonString(Schema.Struct({ request: Schema.NonEmptyString })),
  }),
)

const cancelSent: Turn = (model) =>
  Stream.make<ReadonlyArray<ProviderEvent>>(
    toolCall('cancel_thread_request', 'cancel', {
      request: receipt(resultOf(model, 'send')?.outcome).content.request,
    }),
    responseEnded('ToolUse'),
  )

const incomplete: Turn = () =>
  Stream.make<ReadonlyArray<ProviderEvent>>(assistantText('Partial.'), responseEnded('Length'))

const untilFinished = 'until test -e finished; do sleep 0.02; done'

const waits = [
  {
    kind: 'command',
    start: `await tools.background_command({ action: "start", name: "Tests", command: "${untilFinished}", completion: "resume" })`,
  },
  {
    kind: 'watch',
    start: `await tools.watch({ action: "start", kind: "check", name: "Tests", command: "${untilFinished}", timeout: 600 })`,
  },
]

const skipped = [
  {
    end: 'failed',
    cancels: false,
    stop: () => ({ _tag: 'RunEnded', failure: { reason: 'OutputLimitReached' } }),
  },
  {
    end: 'was cancelled by its sender',
    cancels: true,
    stop: (source: ThreadId) => ({ _tag: 'RunCancelled', source }),
  },
]

const cases = waits.flatMap((wait) => skipped.map((stop) => ({ ...wait, ...stop })))

const conversation = (turns: ReadonlyMap<ThreadId, ReadonlyArray<Turn>>) => {
  const left = new Map(Array.from(turns, ([id, script]) => [id, [...script]]))

  return scriptedProvider(
    Array.from(
      { length: 24 },
      () => (model: ModelRequest) =>
        (left.get(model.threadId)?.shift() ?? reply('Unexpected turn.'))(model),
    ),
    [{ ...stubModel, contextWindow: 200_000 }],
  )
}

const views = Effect.fnUntraced(function* (database: string, id: ThreadId) {
  const authority = yield* makeThreadAuthority

  return yield* Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const { threads } = yield* reader.readWorkspace()

    return [threads.find((thread) => thread.id === id), yield* reader.GetThread({ id })]
  }).pipe(Effect.provide(localWorkspace(database, authority)))
})

test.each(cases)(
  'a $kind still continues its thread after a request run that $end',
  ({ start, cancels, stop }) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { database, directory, project, source, target: peer } = yield* projectPair
        const working = yield* Deferred.make<void>()

        const provider = conversation(
          new Map([
            [
              source,
              [
                script(start),
                reply('Waiting for the tests.'),
                cancels ? () => hold(working) : incomplete,
                reply('The tests passed.'),
              ],
            ],
            [peer, [send(source), reply('Sent.'), cancelSent, reply('Cancelled.')]],
          ]),
        )

        const { execution, store } = yield* requestServer(database, directory, provider)

        const settled = (id: ThreadId, runs: number) =>
          pollUntil(
            store.read(id),
            (events) =>
              tagged(events, 'RunEnded').length + tagged(events, 'RunCancelled').length === runs &&
              !execution.agentBusy(id),
          )

        yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Test it.' })

        yield* settled(source, 1)

        yield* execution.submit({ id: peer, inputId: InputId.make('ask'), text: 'Ask it.' })

        yield* settled(peer, 1)

        if (cancels) {
          yield* Deferred.await(working)

          yield* execution.submit({ id: peer, inputId: InputId.make('stop'), text: 'Never mind.' })
        }

        expect((yield* settled(source, 2)).at(-1)).toMatchObject(stop(peer))

        const waiting = { status: 'Running', waitingFor: ['Tests'], alert: null }

        expect(yield* views(database, source)).toMatchObject([waiting, waiting])

        yield* fs.writeFileString(join(project, 'finished'), '')

        const events = yield* settled(source, 3)

        expect(tagged(events, 'InputQueued').filter(({ background }) => background)).toHaveLength(1)
        expect(tagged(events, 'InputQueued').at(-1)).toMatchObject({ mayCoordinate: true })
        expect(yield* store.backgroundWaits(source)).toEqual([])
      }),
    ),
)

test.each(waits)(
  'a $kind that holds a request answers it after the request run of another thread failed',
  ({ start }) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { database, directory, project, source, target: first } = yield* projectPair
        const second = yield* createThread(database, project)

        const provider = conversation(
          new Map([
            [
              source,
              [script(start), reply('Waiting for the tests.'), incomplete, reply('Tests passed.')],
            ],
            [first, [send(source, true), reply('Sent.'), reply('Noted.')]],
            [second, [send(source), reply('Sent.')]],
          ]),
        )

        const { execution, store } = yield* requestServer(database, directory, provider)

        yield* execution.submit({ id: first, inputId: InputId.make('first'), text: 'Ask it.' })

        yield* pollUntil(store.read(first), (events) =>
          tagged(events, 'ThreadRequestProgress').some(({ waitingFor }) => waitingFor),
        )

        yield* execution.submit({ id: second, inputId: InputId.make('second'), text: 'Ask it.' })

        yield* pollUntil(
          store.read(second),
          (events) => tagged(events, 'ThreadRequestClosed').length === 1,
        )

        expect(tagged(yield* store.read(source), 'RunEnded').at(-1)).toMatchObject({
          failure: { reason: 'OutputLimitReached' },
        })

        yield* fs.writeFileString(join(project, 'finished'), '')

        const events = yield* pollUntil(
          store.read(first),
          (history) => tagged(history, 'ThreadRequestClosed').length === 1,
        )

        expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([
          { status: 'completed', answer: 'Tests passed.' },
        ])
      }),
    ),
)

const user = RunId.make('user-run')
const incoming = RunId.make('incoming-run')
const later = RunId.make('later-run')
const own = RunId.make('own-run')
const early = InputId.make('early')
const command = 900_001

type History = ReadonlyArray<ThreadEventData>

const waited: History = [
  ...startedInput(InputId.make('start'), user),
  startedTests(user, command),
  ended(user),
]

const exited: ThreadEventData = {
  _tag: 'CommandSessionClosed',
  runId: user,
  sessionId: command,
  reason: 'Exited',
  background: { name: 'Tests', completion: 'resume', status: 'completed', finishedAt: 2 },
}

const followUp: ThreadEventData = {
  _tag: 'InputQueued',
  inputId: InputId.make('saved-follow-up'),
  text: '',
  delivery: 'FollowUp',
  continuation: true,
  background: [{ id: command, status: 'completed' }],
  mayCoordinate: true,
  mentions: [],
  attachments: [],
}

const closedRequest: ThreadEventData = {
  _tag: 'ThreadRequestClosed',
  request: InputId.make('check'),
  status: 'completed',
}

const requestRun = fromPeer(InputId.make('incoming'), incoming)
const laterRequestRun = fromPeer(InputId.make('later'), later)
const ownRun: History = startedInput(InputId.make('own'), own)
const queuedEarly = startedInput(early, own).slice(0, 1)

const fails = (
  runId: RunId,
  reason: 'OutputLimitReached' | 'BillingRestricted' | 'AccountChanged' = 'OutputLimitReached',
): ThreadEventData => ({ _tag: 'RunEnded', runId, failure: { reason, message: 'Stopped.' } })

const changesAccount = (runId: RunId): History => [
  { _tag: 'ProviderAccountChanged', runId },
  fails(runId, 'AccountChanged'),
]

type View = {
  readonly status: ThreadSummary['status'] | undefined
  readonly waitingFor: ThreadSummary['waitingFor'] | undefined
}

const running = { status: 'Running', waitingFor: ['Tests'] } as const
const idle = { status: 'Idle', waitingFor: undefined } as const
const failed = { status: 'Failed', waitingFor: undefined } as const

const continues = { view: running, completable: true, delivery: 'Submitted' } as const
const drops = { completable: true, delivery: 'Dropped' } as const
const defers = { completable: false, delivery: 'Deferred' } as const

type Expected = {
  readonly view: View
  readonly completable: boolean
  readonly delivery: 'Submitted' | 'Dropped' | 'Deferred'
  readonly accepted: ReadonlyArray<string>
}

type Case = Expected & {
  readonly name: string
  readonly saved: (target: ThreadId) => History
  readonly lost?: ReadonlyArray<string>
}

const histories: ReadonlyArray<Case> = [
  {
    name: 'its own successful run',
    saved: () => waited,
    ...continues,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'a request run that ended with a failure',
    saved: () => [...waited, ...requestRun, fails(incoming)],
    ...continues,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'a request run that its sender cancelled',
    saved: () => [...waited, ...requestRun, peerCancels(incoming)],
    ...continues,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'two skipped request runs in a row',
    saved: () => [
      ...waited,
      ...requestRun,
      fails(incoming),
      ...laterRequestRun,
      peerCancels(later),
    ],
    ...continues,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'a request run that the user stopped',
    saved: () => [...waited, ...requestRun, userStops(incoming)],
    view: idle,
    ...drops,
    accepted: ['next'],
  },
  {
    name: 'a stop by the user and a failed request run',
    saved: () => [...waited, ...ownRun, userStops(own), ...requestRun, fails(incoming)],
    view: failed,
    ...drops,
    accepted: ['next'],
  },
  {
    name: 'a failure of its own run and a request run that its sender cancelled',
    saved: () => [...waited, ...ownRun, fails(own), ...requestRun, peerCancels(incoming)],
    view: idle,
    ...drops,
    accepted: ['next'],
  },
  {
    name: 'a paused request run',
    saved: () => [
      ...waited,
      ...requestRun,
      { _tag: 'RunPaused', runId: incoming, reason: 'UsageLimitReached', message: 'Paused.' },
    ],
    view: failed,
    ...defers,
    accepted: ['next', 'follow-up'],
    lost: ['next'],
  },
  {
    name: 'an account change in a request run before the follow-up was queued',
    saved: () => [...waited, ...requestRun, ...changesAccount(incoming)],
    ...continues,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'an account change in a request run after the follow-up was queued',
    saved: () => [...waited, exited, followUp, ...requestRun, ...changesAccount(incoming)],
    view: failed,
    ...defers,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'an account change in a request run that left a message of the user queued',
    saved: () => [...waited, ...requestRun, ...queuedEarly, ...changesAccount(incoming)],
    view: failed,
    ...defers,
    accepted: ['early', 'next', 'follow-up'],
    lost: ['early', 'next'],
  },
  {
    name: 'an account change in a request run whose queued message was withdrawn',
    saved: () => [
      ...waited,
      ...requestRun,
      ...queuedEarly,
      ...changesAccount(incoming),
      { _tag: 'InputWithdrawn', inputId: early },
    ],
    ...continues,
    accepted: ['follow-up', 'next'],
  },
  {
    name: 'an account change in a request run that left an outcome queued',
    saved: (target) => [
      ...waited.slice(0, -1),
      sent(user, target, 'check'),
      ended(user),
      closedRequest,
      queuedOutcome(target, 'check', '{"request":"check"}'),
      ...requestRun,
      ...changesAccount(incoming),
    ],
    view: failed,
    completable: true,
    delivery: 'Deferred',
    accepted: ['next', 'outcome:check', 'follow-up'],
    lost: ['next', 'outcome:check'],
  },
  {
    name: 'an account change in its own run that left a message of the user queued',
    saved: () => [...waited, ...ownRun, ...queuedEarly, ...changesAccount(own)],
    view: failed,
    completable: false,
    delivery: 'Dropped',
    accepted: ['early', 'next'],
  },
  {
    name: 'a billing stop in a request run that left a message of the user queued',
    saved: () => [...waited, ...requestRun, ...queuedEarly, fails(incoming, 'BillingRestricted')],
    view: failed,
    ...defers,
    accepted: ['early', 'next', 'follow-up'],
    lost: ['early', 'next'],
  },
  {
    name: 'a billing stop in a request run after the follow-up was queued',
    saved: () => [...waited, exited, followUp, ...requestRun, fails(incoming, 'BillingRestricted')],
    view: running,
    completable: false,
    delivery: 'Submitted',
    accepted: ['follow-up', 'next'],
  },
]

const restarts = [
  { restart: 'after the command ended', exit: [exited] },
  { restart: 'that lost the command', exit: [] },
]

const viewOf = (view: Pick<ThreadSummary, 'status' | 'waitingFor'> | undefined): View => ({
  status: view?.status,
  waitingFor: view?.waitingFor,
})

const saves = <A, E>(database: string, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.flatMap(SqlClient.SqlClient, use).pipe(Effect.provide(threadDatabaseWriter(database)))

const attemptWaits = Effect.fnUntraced(
  function* (database: string, id: ThreadId) {
    const real = yield* makeThreadAuthority
    const selected = yield* Deferred.make<unknown>()
    const submitted = yield* Deferred.make<InputId>()
    const { background } = yield* CommandSessions

    yield* makeBackgroundCompletions(database, background, {
      stored: (thread) => storedThread(database, thread),
      authority: {
        ...real,
        withOwnership: (thread, use) =>
          real
            .withOwnership(thread, use)
            .pipe(Effect.tap((inputId) => Deferred.succeed(selected, inputId))),
      },
      owned: () => false,
      submit: ({ inputId }) => Deferred.succeed(submitted, inputId),
      withdraw: () => Effect.die('Unexpected withdrawal'),
      changes: makeThreadChanges(),
    })

    const inputId = yield* Deferred.await(selected)

    const [row, ...others] = yield* saves(database, (sql) => savedWaits(sql).read(id))

    expect(others).toEqual([])

    if (inputId === undefined) {
      return row ? 'Deferred' : 'Dropped'
    }

    expect<unknown>(yield* Deferred.await(submitted)).toBe(inputId)

    expect(row).toMatchObject({ inputId })

    return 'Submitted'
  },
  Effect.scoped,
  Effect.provide(CommandSessions.layer),
)

const acceptedNames = (events: ReadonlyArray<ThreadEvent>) => {
  const followUps = new Set(
    tagged(events, 'InputQueued').flatMap(({ inputId, background }) =>
      background ? [inputId] : [],
    ),
  )

  return tagged(events, 'InputAccepted').map(({ inputId }): string =>
    followUps.has(inputId) ? 'follow-up' : inputId,
  )
}

test.each(histories.flatMap((entry) => restarts.map((restart) => ({ ...entry, ...restart }))))(
  'after $name and a restart $restart, every reader agrees on the wait',
  ({ saved, exit, view, completable, delivery, accepted, lost }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, source, target } = yield* projectPair
        const before = saved(target)

        yield* appendEvents(database, source, [...before, ...(before.includes(exited) ? [] : exit)])

        const [summary, detail] = yield* views(database, source)
        const named = yield* saves(database, (sql) => readHeldWaits(sql, source))

        const completes = (agent: boolean) =>
          saves(database, (sql) =>
            checkCompletion(sql, source, agent ? 1000 : 0, agent).pipe(Effect.isSuccess),
          )

        expect({
          sidebar: viewOf(summary),
          detail: viewOf(detail),
          status: named ?? undefined,
          awake: yield* continuableWaits(database),
          user: yield* completes(false),
          agent: yield* completes(true),
          delivery: yield* attemptWaits(database, source),
        }).toEqual({
          sidebar: view,
          detail: view,
          status: view.waitingFor,
          awake: view.status === 'Running',
          user: completable,
          agent: false,
          delivery,
        })

        const provider = scriptedProvider(Array.from({ length: 4 }, () => reply('Noted.')))
        const { execution, store } = yield* requestServer(database, directory, provider)
        const started = before.filter(({ _tag }) => _tag === 'InputAccepted').length
        const order = exit.length > 0 || before.includes(exited) ? accepted : (lost ?? accepted)

        const settledAt = (count: number) =>
          pollUntil(
            store.read(source),
            (events) =>
              tagged(events, 'InputAccepted').length === started + count &&
              !execution.agentBusy(source),
          )

        yield* settledAt(delivery === 'Submitted' ? 1 : 0)

        yield* submitWhenParked(execution, {
          id: source,
          inputId: InputId.make('next'),
          text: 'Go on.',
        })

        const events = yield* settledAt(order.length)

        expect(acceptedNames(events).slice(started)).toEqual([...order])
        expect(yield* store.backgroundWaits(source)).toEqual([])
      }),
    ),
)

test('a watch that ends after a restart continues its thread past a skipped request run', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { database, directory, project, source } = yield* projectPair

      yield* appendEvents(database, source, startedInput(InputId.make('start'), user))

      yield* saves(database, (sql) =>
        savedWatches(sql).save({
          threadId: source,
          id: command,
          runId: user,
          name: 'Tests',
          watch: {
            target: { kind: 'check', command: untilFinished, interval: 60 },
            startedAt: 1,
            deadline: 4_000_000_000_000,
          },
        }),
      )

      yield* appendEvents(database, source, [ended(user), ...requestRun, fails(incoming)])

      const provider = scriptedProvider([reply('The tests passed.')])
      const { execution, store } = yield* requestServer(database, directory, provider)

      expect(yield* store.backgroundWaits(source)).toMatchObject([{ name: 'Tests', inputId: null }])

      yield* fs.writeFileString(join(project, 'finished'), '')

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 3 && !execution.agentBusy(source),
      )

      expect(tagged(events, 'InputQueued').at(-1)).toMatchObject({
        background: [{ id: command, status: 'completed', watch: { result: 'met' } }],
      })
    }),
  ))

test('a command lost in a restart continues its thread after the interrupted request run fails', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const request = InputId.make('incoming')

      yield* appendEvents(database, target, [
        ...startedInput(InputId.make('ask'), own),
        sent(own, source, request, false),
        ended(own),
      ])

      yield* appendEvents(database, source, [...waited, ...fromPeer(request, incoming, target)])

      const provider = conversation(new Map([[source, [incomplete, reply('Checked.')]]]))
      const { execution, store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 3 && !execution.agentBusy(source),
      )

      expect(tagged(events, 'RunEnded')[1]).toMatchObject({
        runId: incoming,
        failure: { reason: 'OutputLimitReached' },
      })

      expect(tagged(events, 'InputQueued').at(-1)).toMatchObject({
        background: [{ id: command, status: 'error', lost: true }],
        mayCoordinate: true,
      })
    }),
  ))

const queuedRequest = (thread: ThreadId): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId: InputId.make('earlier'),
  text: 'earlier',
  origin: { thread, request: InputId.make('earlier'), kind: 'Request' },
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
})

const released = [
  {
    kind: 'an outcome',
    asked: () => [],
    saved: (target: ThreadId) => [
      sent(user, target, 'check'),
      ended(user),
      closedRequest,
      queuedOutcome(target, 'check', '{"request":"check"}'),
    ],
    first: 'outcome:check',
  },
  {
    kind: 'a request',
    asked: (source: ThreadId) => [
      ...startedInput(InputId.make('ask'), own),
      sent(own, source, 'earlier', false),
      ended(own),
    ],
    saved: (target: ThreadId) => [ended(user), queuedRequest(target)],
    first: 'earlier',
  },
]

test.each(released)(
  '$kind that an account change left queued runs before the follow-up once a new request run failed',
  ({ asked, saved, first }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, source, target } = yield* projectPair

        yield* appendEvents(database, target, asked(source))

        yield* appendEvents(database, source, [
          ...waited.slice(0, -1),
          ...saved(target),
          ...requestRun,
          ...changesAccount(incoming),
          ...laterRequestRun,
          fails(later),
        ])

        const [sidebar] = yield* views(database, source)

        expect(sidebar).toMatchObject({
          status: 'Running',
          waitingFor: expect.arrayContaining(['Tests']),
        })

        const provider = scriptedProvider([reply('Noted.'), reply('Checked.')])
        const { execution, store } = yield* requestServer(database, directory, provider)

        const events = yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'RunEnded').length === 5 && !execution.agentBusy(source),
        )

        expect(acceptedNames(events).slice(-2)).toEqual([first, 'follow-up'])
        expect(yield* store.backgroundWaits(source)).toEqual([])
      }),
    ),
)

test('one sidebar read decides the waits of each thread from its own runs', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target, project } = yield* projectPair
      const third = yield* createThread(database, project)

      yield* appendEvents(database, source, [...waited, ...requestRun, fails(incoming)])

      yield* appendEvents(database, target, [...waited, ...ownRun, fails(own)])

      yield* appendEvents(database, third, [...waited, ...requestRun, peerCancels(incoming)])

      const { threads } = yield* WorkspaceReader.use((reader) => reader.readWorkspace()).pipe(
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
      )

      expect(
        [source, target, third].map((id) => viewOf(threads.find((thread) => thread.id === id))),
      ).toEqual([running, failed, running])
    }),
  ))
