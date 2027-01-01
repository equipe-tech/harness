import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, RunId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Schema } from 'effect'

import { parkedRun, savedRun } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { queued } from './agent-delivery.fixture.ts'
import { readOnlyDelivery } from './agent-delivery.ts'
import { makeCoordinationOperations } from './coordination-operations.ts'
import { makeOutcomeDelivery } from './outcome-delivery.ts'
import { trackRequest } from './request-delivery.ts'
import type { DeliveryServices } from './request-delivery.ts'
import { nextProgress, observeRequest } from './request-progress.ts'
import { makeRequestTracker } from './request-reconciliation.ts'
import { createThread, run, startedInput } from './scenario.test-utils.ts'
import { ThreadArchive } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadOrganization } from './thread-organization.ts'
import { fromPeer, queuedOutcome, sent, startedTests } from './thread-requests.events.fixture.ts'
import { projectPair } from './thread-requests.fixture.ts'

const invitation = ObjectiveId.make('check')
const request = InputId.make('invitation:' + 'b'.repeat(64))
const runId = RunId.make('invited')
const ordinary = InputId.make('ordinary')
const closed = { _tag: 'ThreadRequestClosed', request, status: 'completed' } as const

const held = (run: RunId, id: number, name: string) => [
  startedTests(run, id, name),
  { _tag: 'RunEnded', runId: run, waits: [{ id, runId: run }] } as const,
]

const pair = Effect.gen(function* () {
  const context = yield* projectPair
  const { database, source, target } = context
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  const intent = yield* store.append(source, {
    ...sent(savedRun, target, request, false),
    invitation,
  })

  if (intent._tag !== 'ThreadRequested') {
    return yield* Effect.die('Missing invitation.')
  }

  const receipt = {
    ...queued,
    inputId: request,
    origin: { kind: 'Request', thread: source, request, invitation },
  } as const

  return { ...context, store, intent, receipt }
})

test('a held invitation reports only status and IDs until its last wait is lost', () =>
  run(
    Effect.gen(function* () {
      const { target, store, intent, receipt } = yield* pair

      yield* store.appendBatch(target, [
        receipt,
        { _tag: 'InputAccepted', runId, inputId: request },
        ...held(runId, 1, 'Private command'),
      ])

      const observed = yield* observeRequest(store, target, request)

      expect(nextProgress(intent, [], observed)).toEqual({
        _tag: 'ThreadRequestProgress',
        request,
        targetRun: runId,
        status: 'running',
      })

      expect(observed.waitingFor).toBeUndefined()

      yield* store.acknowledgeWait(target, 1)

      expect((yield* observeRequest(store, target, request)).state).toEqual({
        _tag: 'ThreadRequestClosed',
        request,
        targetRun: runId,
        status: 'cancelled',
      })
    }),
  ))

const directory = Effect.gen(function* () {
  const context = yield* pair
  const { database, source, target } = context

  const execute = makeCoordinationOperations(
    database,
    yield* makeThreadAuthority,
    yield* Effect.provide(ThreadOrganization, ThreadOrganization.readOnly),
    yield* Effect.provide(ThreadArchive, ThreadArchive.readOnly),
    makeThreadChanges(),
  )

  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
  const status = Effect.map(execute(source, 'thread_status', { threads: [target] }), decode)
  const list = Effect.map(execute(source, 'threads', { status: 'Running' }), decode)

  const reverse = Effect.map(execute(target, 'thread_status', { threads: [source] }), decode)

  return { ...context, status, list, reverse, execute, decode }
})

test('thread_status distinguishes a saved invitation from a queued one without disclosing recipient waits', () =>
  run(
    Effect.gen(function* () {
      const { target, store, status, receipt } = yield* directory
      const privateRun = RunId.make('private')

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('private'), privateRun),
        ...held(privateRun, 1, 'Private command'),
      ])

      const saved = yield* status

      expect(saved).toMatchObject({ threads: [{ requests: [{ request, status: 'saved' }] }] })
      expect(JSON.stringify(saved)).not.toContain('Private command')

      yield* store.append(target, receipt)

      const queuedStatus = yield* status

      expect(queuedStatus).toMatchObject({
        threads: [{ requests: [{ request, status: 'queued' }] }],
      })

      expect(JSON.stringify(queuedStatus)).not.toContain('Private command')
    }),
  ))

test('directory views hide invitation commands while ordinary requests and unrelated peers still name waits', () =>
  run(
    Effect.gen(function* () {
      const { database, project, target, source, store, receipt, status, list } = yield* directory
      const other = yield* createThread(database, project)
      const unrelated = RunId.make('unrelated')
      const requested = RunId.make('requested')

      yield* store.appendBatch(other, [
        ...startedInput(InputId.make('other'), unrelated),
        ...held(unrelated, 1, 'Unrelated'),
      ])

      yield* store.append(source, sent(savedRun, target, ordinary, false))

      yield* store.appendBatch(target, [
        receipt,
        { _tag: 'InputAccepted', runId, inputId: request },
        ...held(runId, 1, 'Private invitation command'),
        ...fromPeer(ordinary, requested, source),
        ...held(requested, 2, 'Deploy'),
      ])

      const detail = yield* status

      expect(detail).toMatchObject({
        threads: [
          {
            status: 'Running',
            requests: [
              { request, status: 'running' },
              { request: ordinary, status: 'running', waitingFor: ['Deploy'] },
            ],
          },
        ],
      })

      expect(JSON.stringify(detail)).not.toContain('Private invitation command')

      yield* store.append(source, closed)

      const listed = yield* list

      expect(listed).toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining({ id: target, status: 'Running' }),
          expect.objectContaining({ id: other, waitingFor: ['Unrelated'] }),
        ]),
      })

      expect(JSON.stringify(listed)).not.toContain('Private invitation command')
    }),
  ))

test('a co-invitee sees ordinary waits but no command names from an invitation or its continuation', () =>
  run(
    Effect.gen(function* () {
      const { database, project, source, target, receipt, store, execute, decode } =
        yield* directory

      const peer = yield* createThread(database, project)
      const inputId = InputId.make('invitation:' + 'c'.repeat(64))
      const next = InputId.make('continue')
      const resumed = RunId.make('continued')
      const local = RunId.make('local')

      yield* store.append(source, { ...sent(savedRun, peer, inputId, false), invitation })

      yield* store.appendBatch(peer, [
        { ...receipt, inputId, origin: { ...receipt.origin, request: inputId } },
        { _tag: 'InputAccepted', inputId, runId },
      ])

      yield* store.appendBatch(target, [
        receipt,
        { _tag: 'InputAccepted', runId, inputId: request },
        ...held(runId, 1, 'Private command'),
      ])

      const list = Effect.map(execute(peer, 'threads', { status: 'Running' }), decode)
      const status = Effect.map(execute(peer, 'thread_status', { threads: [target] }), decode)
      const initial = [yield* list, yield* status]

      yield* store.appendBatch(target, [
        {
          ...receipt,
          inputId: next,
          continuation: true,
          background: [{ id: 1, status: 'completed' }],
        },
        { _tag: 'InputAccepted', inputId: next, runId: resumed },
        startedTests(resumed, 2, 'Private continuation'),
        startedTests(resumed, 4, 'Deploy'),
        {
          _tag: 'RunEnded',
          runId: resumed,
          waits: [
            { id: 2, runId: resumed },
            { id: 4, runId: resumed },
          ],
        },
        ...startedInput(ordinary, local),
        ...held(local, 3, 'Deploy'),
      ])

      const mixed = [yield* list, yield* status]

      expect(initial).toMatchObject([
        { threads: [{ id: target, status: 'Running' }] },
        { threads: [{ id: target, status: 'Running' }] },
      ])

      expect(JSON.stringify(initial)).not.toContain('Private command')
      expect(JSON.stringify(mixed)).not.toContain('Private continuation')

      expect(mixed).toMatchObject([
        { threads: [{ id: target, waitingFor: ['Deploy'] }] },
        { threads: [{ id: target, waitingFor: ['Deploy'] }] },
      ])
    }),
  ))

test('an invited peer cannot read the sender’s command names after the invitation closes', () =>
  run(
    Effect.gen(function* () {
      const { source, store, reverse, status } = yield* directory

      yield* store.appendBatch(source, [
        { ...closed, status: 'unavailable', reason: 'Unauthorized' },
        ...startedInput(InputId.make('private'), savedRun),
        ...held(savedRun, 1, 'Sender command'),
      ])

      expect(yield* status).toMatchObject({
        threads: [{ requests: [{ request, status: 'unavailable', reason: 'Unauthorized' }] }],
      })

      const view = yield* reverse

      expect(view).toMatchObject({ threads: [{ id: source, status: 'Running' }] })
      expect(JSON.stringify(view)).not.toContain('Sender command')
    }),
  ))

test('a reused command ID cannot disclose an invitation wait through an older ordinary request', () =>
  run(
    Effect.gen(function* () {
      const { source, target, store, receipt, status } = yield* directory
      const previous = RunId.make('previous')

      yield* store.append(source, sent(savedRun, target, ordinary, false))

      yield* store.appendBatch(target, [
        ...fromPeer(ordinary, previous, source),
        ...held(previous, 1, 'Previous command'),
      ])

      yield* store.acknowledgeWait(target, 1)

      yield* store.appendBatch(target, [
        receipt,
        { _tag: 'InputAccepted', runId, inputId: request },
        startedTests(runId, 1, 'Private invitation command'),
      ])

      expect(JSON.stringify(yield* status)).not.toContain('Private invitation command')

      yield* store.append(target, { _tag: 'RunEnded', runId, waits: [{ id: 1, runId }] })

      expect(JSON.stringify(yield* status)).not.toContain('Private invitation command')

      const next = InputId.make('next')
      const resumed = RunId.make('resumed')

      yield* store.appendBatch(target, [
        {
          _tag: 'InputQueued',
          inputId: next,
          text: '',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
          continuation: true,
          background: [{ id: 1, status: 'completed' }],
        },
        { _tag: 'InputAccepted', runId: resumed, inputId: next },
        { _tag: 'RunEnded', runId: resumed },
      ])

      expect((yield* observeRequest(store, target, ordinary)).state).toMatchObject({
        _tag: 'ThreadRequestClosed',
        status: 'cancelled',
      })
    }),
  ))

const delivery = (woken: Array<string>): DeliveryServices => ({
  ...readOnlyDelivery,
  changes: makeThreadChanges(),
  fetchBase: () => Effect.succeedNone,
  place: () => Effect.die('Unexpected placement'),
  submitAgent: (_, inputs) =>
    Effect.sync(() => {
      woken.push(...inputs.map(({ inputId }) => inputId))
    }),
  resumeAgent: () =>
    Effect.sync(() => {
      woken.push('resumed')
    }),
  resumeAcceptedAgent: (_, inputId) =>
    Effect.sync(() => {
      woken.push(inputId)
    }),
})

test('startup does not register a parked invitation or turn it into an awaited request', () =>
  run(
    Effect.gen(function* () {
      const { database, source, store, policy } = yield* pair

      yield* store.appendBatch(source, [...parkedRun({ join: request }), closed])

      const tracker = yield* makeRequestTracker(database, store, policy, delivery([]))

      expect([...(yield* store.awaitedRequests(source))]).toEqual([])
      expect(tracker.active.has(request)).toBe(false)
    }),
  ))

test('startup never resumes an invitation disguised as an accepted outcome', () =>
  run(
    Effect.gen(function* () {
      const { database, target, source, store, policy } = yield* pair
      const notice = queuedOutcome(target, request, 'Private answer')
      const woken: Array<string> = []

      yield* store.appendBatch(source, [
        closed,
        notice,
        { _tag: 'InputAccepted', runId: savedRun, inputId: notice.inputId },
      ])

      yield* makeRequestTracker(database, store, policy, delivery(woken))

      expect(woken).toEqual([])
    }),
  ))

test('a stale invitation wait cannot join an ordinary notification or resume a parked sender', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target, project, store, policy, intent } = yield* pair
      const woken: Array<string> = []
      const normal = yield* store.append(source, sent(savedRun, target, ordinary))

      if (normal._tag !== 'ThreadRequested') {
        return yield* Effect.die('Missing request.')
      }

      const completion = { ...closed, request: ordinary }

      yield* store.appendBatch(source, [closed, completion])

      using db = new Database(database)

      db.run('INSERT INTO request_waits(thread_id, request, target) VALUES (?, ?, ?)', [
        source,
        request,
        target,
      ])

      const invite = { ...trackRequest(source, project, intent, true), notify: true }

      const finish = makeOutcomeDelivery(
        store,
        policy,
        delivery(woken),
        new Map([[request, invite]]),
      )

      yield* finish(
        trackRequest(source, project, normal, true),
        yield* store.read(source),
        completion,
      )

      yield* store.appendBatch(source, parkedRun({ join: request }))

      const settled = yield* finish(invite, yield* store.read(source), closed)

      expect(woken).toEqual(['outcome:ordinary'])
      expect(settled).toBe(true)
      expect([...(yield* store.awaitedRequests(source))]).toEqual([ordinary])
    }),
  ))

test('the first of two invitation continuations does not report the work completed', () =>
  run(
    Effect.gen(function* () {
      const { target, store, status, receipt } = yield* directory
      const inputId = InputId.make('invitation:followup')
      const next = RunId.make('continued')

      yield* store.appendBatch(target, [
        receipt,
        { _tag: 'InputAccepted', inputId: request, runId },
        startedTests(runId, 1, 'One'),
        startedTests(runId, 2, 'Two'),
        {
          _tag: 'RunEnded',
          runId,
          waits: [
            { id: 1, runId },
            { id: 2, runId },
          ],
        },
        {
          ...receipt,
          inputId,
          text: '',
          continuation: true,
          mayNotify: true,
          background: [{ id: 1, status: 'completed' }],
        },
        { _tag: 'InputAccepted', inputId, runId: next },
        { _tag: 'RunEnded', runId: next, waits: [{ id: 2, runId }] },
      ])

      expect((yield* observeRequest(store, target, request)).state).toMatchObject({
        _tag: 'Held',
        waits: [2],
      })

      expect(yield* status).toMatchObject({
        threads: [{ requests: [{ request, status: 'running' }] }],
      })
    }),
  ))
