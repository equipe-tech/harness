import { expect, test } from 'bun:test'
import { rename } from 'node:fs/promises'

import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { InputId, NoticeId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Logger, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  hold,
  responseEnded,
  scriptedProvider,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { checkCompletion } from '../../../packages/thread-runtime/src/thread-completion.ts'
import {
  appendEvents,
  createThread,
  pollUntil,
  reply,
  resultOf,
  run,
  startedInput,
  tagged,
} from './scenario.test-utils.ts'
import {
  ended,
  fromPeer,
  peer,
  peerCancels,
  queuedOutcome,
  sent,
  startedTests,
  userStops,
} from './thread-requests.events.fixture.ts'
import { attemptOutcomes, projectPair, requestServer } from './thread-requests.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const user = RunId.make('user-run')
const incoming = RunId.make('incoming-run')
const request = InputId.make('incoming')

const viewOf = (view: Pick<ThreadSummary, 'status' | 'waitingFor'> | undefined) => ({
  status: view?.status,
  waitingFor: view?.waitingFor,
})

const views = (database: string, id: ThreadId) =>
  Effect.gen(function* () {
    const activity = yield* makeThreadAuthority

    return yield* Effect.gen(function* () {
      const reader = yield* WorkspaceReader
      const { threads } = yield* reader.readWorkspace()

      return {
        sidebar: viewOf(threads.find((thread) => thread.id === id)),
        detail: viewOf(yield* reader.GetThread({ id })),
      }
    }).pipe(Effect.provide(localWorkspace(database, activity)))
  })

const completes = (database: string, id: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => checkCompletion(sql, id, 0, false)).pipe(
    Effect.provide(threadDatabaseWriter(database)),
    Effect.isSuccess,
  )

const outputLimit = { reason: 'OutputLimitReached', message: 'Incomplete.' } as const
const awaited = { status: 'Running', waitingFor: ['API review'] } as const
const idle = { status: 'Idle', waitingFor: undefined } as const
const failed = { status: 'Failed', waitingFor: undefined } as const

const wakes = {
  view: awaited,
  completable: false,
  submitted: ['outcome:check'],
  accepted: ['outcome:check', 'next'],
}

const holds = { completable: true, submitted: [], accepted: ['next', 'outcome:check'] }

type History = ReadonlyArray<ThreadEventData>

const asked = (target: ThreadId, runId: RunId): ThreadEventData => ({
  ...sent(runId, target, 'check'),
  title: 'API review',
})

const askedByUser = (target: ThreadId): History => [
  ...startedInput(InputId.make('start'), user),
  asked(target, user),
  ended(user),
]

const early = InputId.make('early')
const own = RunId.make('own-run')
const ownRun: History = startedInput(InputId.make('own'), own)
const later = RunId.make('later-run')
const requestRun: History = fromPeer(request, incoming)
const laterRequestRun: History = fromPeer(InputId.make('later'), later)

const fails = (runId: RunId): ThreadEventData => ({
  _tag: 'RunEnded',
  runId,
  failure: outputLimit,
})

const changesAccount = (runId: RunId): History => [
  { _tag: 'ProviderAccountChanged', runId },
  {
    _tag: 'RunEnded',
    runId,
    failure: { reason: 'AccountChanged', message: 'The account changed.' },
  },
]

const notice: ThreadEventData = {
  _tag: 'ThreadNoticeQueued',
  notice: NoticeId.make('hold'),
  source: peer,
  text: 'Hold.',
}

const continues = (runId: RunId): History => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make('continue'),
    text: '',
    continuation: true,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: InputId.make('continue'), runId },
]

const stops: ReadonlyArray<{
  readonly name: string
  readonly saved: (target: ThreadId) => History
  readonly view: ReturnType<typeof viewOf>
  readonly completable: boolean
  readonly submitted: ReadonlyArray<string>
  readonly accepted: ReadonlyArray<string>
}> = [
  {
    name: 'a request run that its sender cancelled',
    saved: (target) => [...askedByUser(target), ...requestRun, peerCancels(incoming)],
    ...wakes,
  },
  {
    name: 'a request run that the user stopped',
    saved: (target) => [...askedByUser(target), ...requestRun, userStops(incoming)],
    view: idle,
    ...holds,
  },
  {
    name: 'a request run that ended with a failure',
    saved: (target) => [...askedByUser(target), ...requestRun, fails(incoming)],
    ...wakes,
  },
  {
    name: 'a failed request run whose continuation failed too',
    saved: (target) => [
      ...askedByUser(target),
      ...requestRun,
      fails(incoming),
      ...continues(later),
      fails(later),
    ],
    ...wakes,
  },
  {
    name: 'a request run that the user stopped and whose continuation failed',
    saved: (target) => [
      ...askedByUser(target),
      ...requestRun,
      userStops(incoming),
      ...continues(later),
      fails(later),
    ],
    view: failed,
    ...holds,
  },
  {
    name: 'a paused request run',
    saved: (target) => [
      ...askedByUser(target),
      ...requestRun,
      { _tag: 'RunPaused', runId: incoming, reason: 'UsageLimitReached', message: 'Paused.' },
    ],
    view: failed,
    ...holds,
    completable: false,
  },
  {
    name: 'a failed run of the user',
    saved: (target) => [...askedByUser(target), ...ownRun, fails(own)],
    view: failed,
    ...holds,
  },
  {
    name: 'a stop by the user and a failed request run',
    saved: (target) => [
      ...askedByUser(target),
      ...ownRun,
      userStops(own),
      ...requestRun,
      fails(incoming),
    ],
    view: failed,
    ...holds,
  },
  {
    name: 'a stop by the user and a request run that its sender cancelled',
    saved: (target) => [
      ...askedByUser(target),
      ...ownRun,
      userStops(own),
      ...requestRun,
      peerCancels(incoming),
    ],
    view: idle,
    ...holds,
  },
  {
    name: 'a failed run of the user and a request run that its sender cancelled',
    saved: (target) => [
      ...askedByUser(target),
      ...ownRun,
      fails(own),
      ...requestRun,
      peerCancels(incoming),
    ],
    view: idle,
    ...holds,
  },
  {
    name: 'an account change in a request run before the outcome was queued',
    saved: (target) => [...askedByUser(target), ...requestRun, ...changesAccount(incoming)],
    ...wakes,
  },
  {
    name: 'an account change in a request run after the outcome was queued',
    saved: (target) => [
      ...askedByUser(target),
      queuedOutcome(target, 'check', '{"request":"check"}'),
      ...requestRun,
      ...changesAccount(incoming),
    ],
    view: failed,
    ...holds,
  },
  {
    name: 'a notice that arrives after an account change and a queued outcome',
    saved: (target) => [
      ...askedByUser(target),
      queuedOutcome(target, 'check', '{"request":"check"}'),
      ...requestRun,
      ...changesAccount(incoming),
      notice,
    ],
    view: failed,
    ...holds,
  },
  {
    name: 'a notice that arrives after an account change without a queued outcome',
    saved: (target) => [...askedByUser(target), ...requestRun, ...changesAccount(incoming), notice],
    ...wakes,
  },
  {
    name: 'an account change that left a message of the user queued',
    saved: (target) => [
      ...askedByUser(target),
      ...requestRun,
      ...startedInput(early, incoming).slice(0, 1),
      ...changesAccount(incoming),
    ],
    view: failed,
    completable: false,
    submitted: [],
    accepted: ['early', 'next', 'outcome:check'],
  },
  {
    name: 'a billing stop that left a message of the user queued',
    saved: (target) => [
      ...askedByUser(target),
      ...requestRun,
      ...startedInput(early, incoming).slice(0, 1),
      {
        _tag: 'RunEnded',
        runId: incoming,
        failure: { reason: 'BillingRestricted', message: 'No credits.' },
      },
    ],
    view: failed,
    completable: false,
    submitted: [],
    accepted: ['early', 'next', 'outcome:check'],
  },
  {
    name: 'two skipped request runs in a row',
    saved: (target) => [
      ...askedByUser(target),
      ...requestRun,
      fails(incoming),
      ...laterRequestRun,
      peerCancels(later),
    ],
    ...wakes,
  },
  {
    name: 'a stop by the user and a successful request run',
    saved: (target) => [
      ...askedByUser(target),
      ...ownRun,
      userStops(own),
      ...requestRun,
      ended(incoming),
    ],
    ...wakes,
  },
  {
    name: 'only skipped request runs',
    saved: (target) => [
      ...requestRun,
      asked(target, incoming),
      fails(incoming),
      ...laterRequestRun,
      peerCancels(later),
    ],
    ...wakes,
  },
]

test.each(stops)(
  'after $name, delivery, status and completion agree on the outcome',
  ({ saved, view, completable, submitted, accepted }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, source, target, project } = yield* projectPair

        const history = yield* appendEvents(database, source, saved(target))

        expect(yield* views(database, source)).toEqual({ sidebar: view, detail: view })

        yield* appendEvents(database, source, [
          { _tag: 'ThreadRequestClosed', request: InputId.make('check'), status: 'completed' },
        ])

        expect(yield* completes(database, source)).toBe(completable)
        expect(yield* attemptOutcomes(database, source, project)).toEqual([...submitted])

        const provider = scriptedProvider(Array.from({ length: 3 }, () => reply('Noted.')))
        const { execution, store } = yield* requestServer(database, directory, provider)

        const before = tagged(history, 'InputAccepted').length

        yield* pollUntil(
          store.read(source),
          (current) =>
            tagged(current, 'InputAccepted').length === before + submitted.length &&
            !execution.agentBusy(source),
        )

        yield* execution.submit({ id: source, inputId: InputId.make('next'), text: 'Go on.' })

        const events = yield* pollUntil(
          store.read(source),
          (current) =>
            tagged(current, 'InputAccepted').length === before + accepted.length &&
            !execution.agentBusy(source),
        )

        expect(
          tagged(events, 'InputAccepted')
            .slice(before)
            .map(({ inputId }): string => inputId),
        ).toEqual([...accepted])
      }),
    ),
)

const waitsFor = (...waitingFor: ReadonlyArray<string>) => ({
  sidebar: { status: 'Running', waitingFor },
  detail: { status: 'Running', waitingFor },
})

test('an outcome queued before an account change holds a background wait but not a request that is still open', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        asked(target, user),
        { ...sent(user, target, 'second'), title: 'Second review' },
        startedTests(user, 900_001),
        ended(user),
        { _tag: 'ThreadRequestClosed', request: InputId.make('check'), status: 'completed' },
        queuedOutcome(target, 'check', '{"request":"check"}'),
        ...requestRun,
        ...changesAccount(incoming),
      ])

      expect<unknown>(yield* views(database, source)).toEqual(
        waitsFor('API review', 'Second review'),
      )

      yield* appendEvents(database, source, [
        { _tag: 'InputWithdrawn', inputId: InputId.make('outcome:check') },
        { _tag: 'ThreadNotificationSkipped', request: InputId.make('check') },
      ])

      expect<unknown>(yield* views(database, source)).toEqual(waitsFor('Second review', 'Tests'))
    }),
  ))

test('a message of the user shows no result of an earlier run before it is accepted', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target } = yield* projectPair

      yield* appendEvents(database, source, askedByUser(target))

      yield* appendEvents(database, source, startedInput(InputId.make('next'), later).slice(0, 1))

      const [sidebar, detail] = yield* Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const { threads } = yield* reader.readWorkspace()

        return [
          threads.find((thread) => thread.id === source),
          yield* reader.GetThread({ id: source }),
        ]
      }).pipe(Effect.provide(localWorkspace(database, yield* makeThreadAuthority)))

      const expected = { ...awaited, alert: null }

      expect([sidebar, detail]).toMatchObject([expected, expected])
    }),
  ))

const send = (thread: ThreadId, notify: boolean) => () =>
  Stream.make<ReadonlyArray<ProviderEvent>>(
    toolCall('message_thread', 'send', { thread, text: 'Check.', notify }),
    responseEnded('ToolUse'),
  )

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.fromJsonString(Schema.Struct({ request: Schema.NonEmptyString })),
  }),
)

test('a request that its sender cancels does not hold the outcome that the recipient waits for', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const third = yield* createThread(database, project)
      const working = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()

      const turns = new Map([
        [source, [send(target, true), reply('Sent.'), () => hold(working), reply('Noted.')]],
        [
          target,
          [
            () =>
              Stream.fromEffectDrain(Deferred.await(finish)).pipe(
                Stream.concat(reply('Checked.')()),
              ),
          ],
        ],
        [
          third,
          [
            send(source, false),
            reply('Sent.'),
            (model: ModelRequest) =>
              Stream.make<ReadonlyArray<ProviderEvent>>(
                toolCall('cancel_thread_request', 'cancel', {
                  request: receipt(resultOf(model, 'send')?.outcome).content.request,
                }),
                responseEnded('ToolUse'),
              ),
          ],
        ],
      ])

      const provider = scriptedProvider(
        Array.from(
          { length: 12 },
          () => (model: ModelRequest) =>
            (turns.get(model.threadId)?.shift() ?? reply('Done.'))(model),
        ),
        [{ ...stubModel, contextWindow: 200_000 }],
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      yield* pollUntil(store.read(source), (history) => tagged(history, 'RunEnded').length === 1)

      yield* execution.submit({ id: third, inputId: InputId.make('ask'), text: 'Ask it.' })

      yield* Deferred.await(working)

      yield* pollUntil(
        store.read(third),
        (history) => tagged(history, 'RunEnded').length === 1 && !execution.agentBusy(third),
      )

      yield* execution.submit({ id: third, inputId: InputId.make('stop'), text: 'Never mind.' })

      const stopped = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunCancelled').length === 1,
      )

      expect(tagged(stopped, 'RunCancelled')).toMatchObject([{ source: third }])

      yield* Deferred.succeed(finish, undefined)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
      )

      expect(
        tagged(events, 'InputQueued').filter(({ origin }) => origin?.kind === 'Outcome'),
      ).toHaveLength(1)
    }),
  ))

test('an outcome waits for a missing checkout with one warning and arrives when it is back', () => {
  const logs: Array<unknown> = []
  const logger = Logger.make(({ message }) => logs.push(message))

  return run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        { _tag: 'ThreadRequestClosed', request: InputId.make('check'), status: 'completed' },
      ])

      yield* Effect.promise(() => rename(project, project + '-away'))

      const provider = scriptedProvider([reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      yield* Effect.sleep('1 second')

      expect(tagged(yield* store.read(source), 'ThreadNotificationSkipped')).toEqual([])

      expect(
        logs.filter((entry) => JSON.stringify(entry).includes('WorkingDirectoryMissing')),
      ).toHaveLength(1)

      yield* Effect.promise(() => rename(project + '-away', project))

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2,
      )

      expect(tagged(events, 'InputAccepted')).toHaveLength(2)
    }).pipe(Effect.provide(Logger.layer([logger]))),
  )
})
