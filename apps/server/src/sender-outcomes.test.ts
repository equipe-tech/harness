import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Stream } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  stubModel,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  appendEvents,
  createThread,
  pollUntil,
  reply,
  resultOf,
  run,
  serve,
  startedInput,
  tagged,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ended, fromPeer, queuedOutcome, sent } from './thread-requests.events.fixture.ts'
import { attemptOutcomes, projectPair, requestServer } from './thread-requests.fixture.ts'

const user = RunId.make('user-run')
const requested = RunId.make('requested-run')

const closed = (request: string): ThreadEventData => ({
  _tag: 'ThreadRequestClosed',
  request: InputId.make(request),
  status: 'completed',
  targetRun: RunId.make('done'),
  answer: 'Private answer.',
})

const archive = (database: string, target: ThreadId) =>
  Effect.flatMap(ThreadCatalog, (catalog) => catalog.archives.archive(target, 5)).pipe(
    Effect.provide(threadCatalogLayer(database)),
  )

const archiveAndRestore = (database: string, id: ThreadId) =>
  Effect.flatMap(ThreadCatalog, ({ archives }) =>
    Effect.andThen(archives.archive(id, 5), archives.unarchive(id)),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

const names = ({ tools }: ModelRequest) => tools.map(({ name }) => name)

const wakes = (events: ReadonlyArray<ThreadEvent>) => {
  const accepted = tagged(events, 'InputAccepted').filter(({ inputId }) =>
    inputId.startsWith('outcome:'),
  )

  return Array.from(Map.groupBy(accepted, ({ runId }) => runId).values(), (inputs) =>
    inputs
      .map(({ inputId }) => inputId)
      .toSorted()
      .join(' '),
  ).toSorted()
}

test('a restart delivers ready outcomes in one run per authority without waiting for open requests', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const slow = yield* createThread(database, project)

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'api'),
        sent(user, target, 'web'),
        sent(user, slow, 'open'),
        ended(user),
        ...fromPeer(InputId.make('incoming'), requested),
        sent(requested, target, 'forwarded'),
        ended(requested),
        closed('api'),
        closed('web'),
        closed('forwarded'),
      ])

      const provider = scriptedProvider(
        Array.from({ length: 4 }, () => (request: ModelRequest) => {
          return request.threadId === source ? reply('Noted.')() : Stream.never
        }),
      )

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, store } = yield* requestServer(database, directory, provider)

          const events = yield* pollUntil(
            store.read(source),
            (history) => tagged(history, 'RunEnded').length === 4 && !execution.agentBusy(source),
          )

          expect(wakes(events)).toEqual(['outcome:api outcome:web', 'outcome:forwarded'])

          const [shared] = tagged(events, 'InputAccepted').filter(
            ({ inputId }) => inputId === 'outcome:api',
          )

          const senders = provider.requests.filter(({ threadId }) => threadId === source)

          for (const request of senders) {
            expect(names(request).includes('message_thread')).toBe(request.runId === shared?.runId)
          }

          expect(senders).toHaveLength(2)
        }),
      )

      const { store } = yield* requestServer(database, directory, provider)

      expect(tagged(yield* store.read(source), 'RunEnded')).toHaveLength(4)
    }),
  ))

test('an outcome whose recipient was archived before delivery arrives without its answer', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        closed('check'),
      ])

      yield* archive(database, target)

      const provider = scriptedProvider([reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2,
      )

      expect(tagged(events, 'InputQueued').at(-1)?.text).toBe(
        JSON.stringify({ thread: target, request: 'check', status: 'completed', run: 'done' }),
      )
    }),
  ))

test('turning collaboration off records the outcome without waking the sender', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, allow } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        closed('check'),
      ])

      yield* allow(false)

      const provider = scriptedProvider([])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'ThreadNotificationSkipped').length === 1,
      )

      expect(tagged(events, 'InputQueued')).toHaveLength(1)
      expect(provider.requests).toHaveLength(0)
    }),
  ))

const command = (runId: RunId, sessionId: number): ThreadEventData => ({
  _tag: 'CommandSessionOpened',
  runId,
  sessionId,
  background: {
    id: sessionId,
    name: 'Build ' + sessionId,
    command: 'true',
    completion: 'resume',
    status: 'running',
    startedAt: 1,
    lastLine: '',
  },
})

test('background work of different authority continues the thread in separate runs', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* appendEvents(database, id, [
        ...startedInput(InputId.make('start'), user),
        command(user, 900_001),
        ended(user),
        ...fromPeer(InputId.make('incoming'), requested),
        command(requested, 900_002),
        ended(requested),
      ])

      const provider = scriptedProvider([reply('Noted.'), reply('Noted.')])

      yield* serve(database, provider)

      const events = yield* pollUntil(
        savedEvents(database, id),
        (history) => tagged(history, 'RunEnded').length === 4,
      )

      const followUps = tagged(events, 'InputQueued').filter(({ background }) => background)

      expect(
        followUps
          .map(({ background, mayCoordinate }) => ({
            commands: background?.map((entry) => entry.id),
            mayCoordinate,
          }))
          .toSorted((left, right) => (left.commands?.[0] ?? 0) - (right.commands?.[0] ?? 0)),
      ).toEqual([
        { commands: [900_001], mayCoordinate: true },
        { commands: [900_002], mayCoordinate: undefined },
      ])
    }),
  ))

test.each([
  { origin: 'the user', saved: startedInput(InputId.make('first'), user), allowed: true },
  { origin: 'another thread', saved: fromPeer(InputId.make('first'), user), allowed: false },
])('Continue keeps the authority of a run that $origin started', ({ saved, allowed }) =>
  run(
    Effect.gen(function* () {
      const { database, directory, source } = yield* projectPair

      yield* appendEvents(database, source, [...saved, { _tag: 'RunCancelled', runId: user }])

      const provider = scriptedProvider([reply('Done.')])
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('continue'),
        text: '',
        continuation: true,
      })

      yield* pollUntil(store.read(source), (history) => tagged(history, 'RunEnded').length === 1)

      expect(names(provider.requestAt(0)).includes('message_thread')).toBe(allowed)
    }),
  ),
)

test('woken runs stop at 32 requests until the user writes again', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const woken = RunId.make('woken')
      const wake = InputId.make('outcome:first')
      const earlier = Array.from({ length: 32 }, (_, index) => 'earlier-' + index)

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'first'),
        ended(user),
        closed('first'),
        {
          _tag: 'InputQueued',
          inputId: wake,
          text: '{}',
          origin: { thread: target, request: InputId.make('first'), kind: 'Outcome' },
          mayCoordinate: true,
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId: wake, runId: woken },
        ...earlier.flatMap((request) => [sent(woken, target, request, false), closed(request)]),
        sent(woken, target, 'last'),
        ended(woken),
        closed('last'),
      ])

      const send = (id: string) => () =>
        Stream.make(
          toolCall('message_thread', id, { thread: target, text: id, notify: false }),
          responseEnded('ToolUse'),
        )

      const sender = [send('refused'), reply('Reported.'), send('allowed'), reply('Sent.')]

      const provider = scriptedProvider(
        Array.from({ length: 6 }, () => (request: ModelRequest) => {
          const turn = request.threadId === source ? sender.shift() : undefined

          return turn ? turn() : reply('Checked.')()
        }),
        [{ ...stubModel, contextWindow: 200_000 }],
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 3 && !execution.agentBusy(source),
      )

      expect(resultOf(provider.requestAt(1), 'refused')?.outcome).toEqual({
        _tag: 'Failed',
        message:
          'This thread already sent 32 requests since the last user message. Finish with what you have or report to the user.',
      })

      yield* execution.submit({ id: source, inputId: InputId.make('more'), text: 'Send one more.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 4,
      )

      expect(tagged(events, 'ThreadRequested').at(-1)).toMatchObject({ text: 'allowed' })
    }),
  ))

test('a restart withdraws a queued answer when its recipient was archived', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        closed('check'),
        queuedOutcome(target, 'check', '{"request":"check","answer":"Private answer."}'),
      ])

      yield* archive(database, target)

      const provider = scriptedProvider([reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) =>
          tagged(history, 'ThreadNotificationSkipped').length === 1 ||
          tagged(history, 'RunEnded').length === 2,
      )

      expect(provider.requests).toHaveLength(0)
      expect(tagged(events, 'InputWithdrawn')).toMatchObject([{ inputId: 'outcome:check' }])
    }),
  ))

test('an outcome that an older build queued does not take the authority of the others', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'old'),
        sent(user, target, 'new'),
        ended(user),
        closed('old'),
        queuedOutcome(target, 'old', '{"request":"old"}'),
        closed('new'),
      ])

      const provider = scriptedProvider([reply('Noted.'), reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 3,
      )

      expect(wakes(events)).toEqual(['outcome:new', 'outcome:old'])

      const fresh = tagged(events, 'InputAccepted').find(({ inputId }) => inputId === 'outcome:new')

      expect(
        provider.requests
          .filter((request) => names(request).includes('message_thread'))
          .map(({ runId }) => runId),
      ).toEqual(fresh ? [fresh.runId] : [])
    }),
  ))

test('one archived recipient does not withhold the answers of the others', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const gone = yield* createThread(database, project)

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'api'),
        sent(user, gone, 'web'),
        ended(user),
        closed('api'),
        closed('web'),
      ])

      yield* archive(database, gone)

      const provider = scriptedProvider([reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2,
      )

      expect(wakes(events)).toEqual(['outcome:api outcome:web'])

      expect(
        Object.fromEntries(
          tagged(events, 'InputQueued').map(({ inputId, text }) => [
            inputId,
            text.includes('Private answer.'),
          ]),
        ),
      ).toEqual({ start: false, 'outcome:api': true, 'outcome:web': false })
    }),
  ))

test('a restart resumes a run that already accepted several outcomes', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const woken = RunId.make('woken')

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'api'),
        sent(user, target, 'web'),
        ended(user),
        closed('api'),
        closed('web'),
        queuedOutcome(target, 'api', 'The API is ready.'),
        queuedOutcome(target, 'web', 'The page is ready.'),
        { _tag: 'InputAccepted', inputId: InputId.make('outcome:api'), runId: woken },
        { _tag: 'InputAccepted', inputId: InputId.make('outcome:web'), runId: woken },
      ])

      const provider = scriptedProvider([reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2,
      )

      expect(tagged(events, 'RunEnded').at(-1)).toMatchObject({ runId: woken })
      expect(tagged(events, 'InputAccepted')).toHaveLength(3)

      const resumed = provider.requestAt(0)
      const context = JSON.stringify(resumed.messages)

      expect(resumed.runId).toBe(woken)
      expect(context.split('The API is ready.')).toHaveLength(2)
      expect(context.split('The page is ready.')).toHaveLength(2)
    }),
  ))

test('an account change does not lose an outcome that was already queued', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const changed = RunId.make('changed')
      const later = RunId.make('later')

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        closed('check'),
        queuedOutcome(target, 'check', '{"request":"check"}'),
        ...startedInput(InputId.make('second'), changed),
        { _tag: 'ProviderAccountChanged', runId: changed },
        {
          _tag: 'RunEnded',
          runId: changed,
          failure: { reason: 'AccountChanged', message: 'The account changed.' },
        },
        ...startedInput(InputId.make('third'), later),
        ended(later),
      ])

      const provider = scriptedProvider([reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) =>
          tagged(history, 'RunEnded').length === 4 ||
          tagged(history, 'ThreadNotificationSkipped').length > 0,
      )

      expect(tagged(events, 'ThreadNotificationSkipped')).toEqual([])
      expect(wakes(events)).toEqual(['outcome:check'])
    }),
  ))

test.each([
  { when: 'before', earlier: [], later: [closed('check')] },
  { when: 'after', earlier: [closed('check')], later: [] },
])(
  'a sender archived and restored $when the outcome closes gets only the requests sent afterwards',
  ({ earlier, later }) =>
    run(
      Effect.gen(function* () {
        const { database, source, target, project } = yield* projectPair

        yield* appendEvents(database, source, [
          ...startedInput(InputId.make('start'), user),
          sent(user, target, 'check'),
          ended(user),
          ...earlier,
        ])

        yield* archiveAndRestore(database, source)

        yield* appendEvents(database, source, [
          ...later,
          sent(user, target, 'fresh'),
          closed('fresh'),
        ])

        expect(yield* attemptOutcomes(database, source, project)).toEqual(['outcome:fresh'])
      }),
    ),
)

test('a restart does not wake a restored sender for a request that was open when it was archived', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
      ])

      yield* archiveAndRestore(database, source)

      const provider = scriptedProvider([reply('Checked.'), reply('Noted.')])
      const { store } = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        store.read(source),
        (history) =>
          tagged(history, 'ThreadNotificationSkipped').length > 0 ||
          tagged(history, 'InputAccepted').length > 1,
      )

      expect(wakes(events)).toEqual([])
      expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
    }),
  ))

test('an outcome queued before an account change waits for new input', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const changed = RunId.make('changed')

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
        closed('check'),
        queuedOutcome(target, 'check', '{"request":"check"}'),
        ...fromPeer(InputId.make('incoming'), changed),
        { _tag: 'ProviderAccountChanged', runId: changed },
        {
          _tag: 'RunEnded',
          runId: changed,
          failure: { reason: 'AccountChanged', message: 'The account changed.' },
        },
      ])

      expect(yield* attemptOutcomes(database, source, project)).toEqual([])

      const provider = scriptedProvider([reply('Hello.'), reply('Noted.')])
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('next'), text: 'Go on.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 4 && !execution.agentBusy(source),
      )

      expect(tagged(events, 'ThreadNotificationSkipped')).toEqual([])

      expect(
        tagged(events, 'InputAccepted')
          .slice(2)
          .map(({ inputId }): string => inputId),
      ).toEqual(['next', 'outcome:check'])
    }),
  ))

test('a request queued before an account change waits for new input instead of failing', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const changed = RunId.make('changed')

      yield* appendEvents(database, source, [
        ...startedInput(InputId.make('start'), user),
        sent(user, target, 'check'),
        ended(user),
      ])

      yield* appendEvents(database, target, [
        ...startedInput(InputId.make('own'), changed),
        {
          _tag: 'InputQueued',
          inputId: InputId.make('check'),
          text: 'check',
          origin: { thread: source, request: InputId.make('check'), kind: 'Request' },
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
        },
        { _tag: 'ProviderAccountChanged', runId: changed },
        {
          _tag: 'RunEnded',
          runId: changed,
          failure: { reason: 'AccountChanged', message: 'The account changed.' },
        },
      ])

      expect(yield* attemptOutcomes(database, source, project)).toEqual([])

      const provider = scriptedProvider(Array.from({ length: 4 }, () => reply('Noted.')))
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('next'), text: 'Go on.' })

      const events = yield* pollUntil(
        store.read(target),
        (history) => tagged(history, 'RunEnded').length === 3 && !execution.agentBusy(target),
      )

      expect(
        tagged(events, 'InputAccepted')
          .slice(1)
          .map(({ inputId }): string => inputId),
      ).toEqual(['next', 'check'])
    }),
  ))
