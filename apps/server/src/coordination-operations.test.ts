import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Schema } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import { recordPlans, threadScans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import { seedRoom } from '../../../packages/thread-runtime/src/room-logs.fixture.ts'
import { makeCoordinationOperations } from './coordination-operations.ts'
import { run, startedInput, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadOrganization, threadOrganizationLayer } from './thread-organization.ts'
import { ended, fromPeer, sent } from './thread-requests.events.fixture.ts'
import { setCollaboration } from './thread-requests.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const target = ThreadId.make('client')
const peer = ThreadId.make('private-peer')

const observed = {
  lifecycle: 'Active',
  revision: null,
  sequence: expect.any(Number),
  canComplete: expect.any(Boolean),
  canReopen: false,
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const denied = { _tag: 'ToolFailure' }

const manageable = Effect.fnUntraced(function* (beforeWrite: Effect.Effect<void> = Effect.void) {
  const { database, cwd: project, id: source } = yield* threadProject
  const authority = yield* makeThreadAuthority
  const catalog = threadCatalogLayer(database)
  const archiving = yield* Deferred.make<void>()

  const services = yield* Layer.build(
    Layer.mergeAll(
      threadArchiveLayer(authority).pipe(
        Layer.updateService(WorktreeReclaim, (worktrees) => ({
          ...worktrees,
          exclusive: (write) =>
            Effect.andThen(Deferred.succeed(archiving, undefined), worktrees.exclusive(write)),
        })),
      ),
      threadOrganizationLayer(database),
      ThreadStore.sqlite(database),
    ).pipe(
      Layer.provideMerge([worktreeReclaimLayer(), ThreadExecution.readOnly]),
      Layer.provideMerge(catalog),
      Layer.provide(BunServices.layer),
    ),
  )

  const threads = Context.get(services, ThreadCatalog)
  const store = Context.get(services, ThreadStore)

  const create = (startId: ThreadId, cwd = project) =>
    threads.create({
      cwd,
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
      systemPrompt: '',
      startId,
    })

  yield* create(target)

  yield* create(peer, join(project, 'other'))

  const changes = makeThreadChanges()

  const organization = Context.get(services, ThreadOrganization)

  const execute = makeCoordinationOperations(
    database,
    authority,
    {
      ...organization,
      rename: (...args) => Effect.andThen(beforeWrite, organization.rename(...args)),
      pin: (...args) => Effect.andThen(beforeWrite, organization.pin(...args)),
    },
    Context.get(services, ThreadArchive),
    changes,
  )

  const call = (name: string, args: Schema.Json) =>
    execute(source, name, args).pipe(Effect.map(decode))

  const coordination = makeCoordination(database)
  const collaborate = (value: boolean) => setCollaboration(database, value)

  const worktrees = Context.get(services, WorktreeReclaim)

  return {
    database,
    authority,
    project,
    source,
    changes,
    call,
    coordination,
    collaborate,
    create,
    threads,
    store,
    worktrees,
    archiving,
  }
})

const fixture = manageable()

test('searches threads of the same project by title and group', () =>
  run(
    Effect.gen(function* () {
      const { call, project, source, coordination, threads } = yield* fixture

      yield* threads.organization.rename(source, 'Sender title')

      yield* threads.organization.rename(target, 'Public contract')

      yield* threads.organization.rename(peer, 'Private contract')

      yield* coordination.started(source, target)

      const id = (yield* coordination.get(project)).groups[0]?.id ?? 'missing'

      const listed = {
        id: target,
        location: project,
        title: 'Public contract',
        status: 'Idle',
        pinned: false,
        group: { id, name: 'Sender title' },
        ...observed,
      }

      expect(yield* call('threads', {})).toEqual({ threads: [listed] })
      expect(yield* call('threads', { query: 'CONTRACT' })).toEqual({ threads: [listed] })
      expect(yield* call('threads', { query: 'sender' })).toEqual({ threads: [listed] })
      expect(yield* call('threads', { query: 'private' })).toEqual({ threads: [] })

      expect(yield* Effect.flip(call('thread_status', { threads: [target, peer] }))).toMatchObject(
        denied,
      )
    }),
  ))

test('reports only caller request progress, never questions, notifications or later runs', () =>
  run(
    Effect.gen(function* () {
      const { source, database, authority, project, call, store } = yield* fixture
      const runId = RunId.make('request-run')
      const toolCallId = ToolCallId.make('ask')
      const inputId = InputId.make('job')

      const queued = (id: string, thread = source, kind: 'Request' | 'Outcome' = 'Request') => ({
        _tag: 'InputQueued' as const,
        inputId: InputId.make(id),
        text: 'Private prompt',
        delivery: 'FollowUp' as const,
        attachments: [],
        mentions: [],
        origin: { thread, request: InputId.make('request-' + id), kind },
      })

      const asked = (id: string) => ({
        _tag: 'ThreadRequested' as const,
        runId: RunId.make('sender'),
        toolCallId: ToolCallId.make('send-' + id),
        request: InputId.make('request-' + id),
        target,
        text: 'Private prompt',
        notify: false,
      })

      yield* store.appendBatch(source, [asked('job'), asked('next')])

      yield* store.appendBatch(target, [
        queued('other', peer),
        queued('notice', source, 'Outcome'),
        queued('job'),
        { _tag: 'InputAccepted', inputId, runId },
        queued('next'),
      ])

      const { transformer, plans } = recordPlans()

      const status = call('thread_status', { threads: [target] }).pipe(
        Effect.provideService(Statement.CurrentTransformer, transformer),
      )

      const expected = (state: string, progress: string) => ({
        threads: [
          {
            id: target,
            location: project,
            pinned: false,
            status: state,
            ...observed,
            requests: [
              { request: 'request-job', status: progress },
              { request: 'request-next', status: 'queued' },
            ],
          },
        ],
      })

      expect(yield* authority.withOwnership(target, (owner) => owner.trackRun(status))).toEqual(
        expected('Running', 'running'),
      )

      yield* store.append(target, {
        _tag: 'QuestionAsked',
        runId,
        toolCallId,
        questions: [{ question: 'Private question', field: 'ShortText', options: [] }],
      })

      expect(yield* status).toEqual(expected('Waiting', 'waiting'))

      yield* store.appendBatch(target, [
        {
          _tag: 'QuestionAnswered',
          runId,
          toolCallId,
          inputId: InputId.make('answer'),
          text: 'Private answer',
        },
        { _tag: 'RunEnded', runId },
        { _tag: 'InputAccepted', inputId: InputId.make('manual'), runId: RunId.make('unrelated') },
        { _tag: 'RunCancelled', runId: RunId.make('unrelated') },
      ])

      expect(yield* status).toEqual(expected('Idle', 'taken_over'))

      const next = RunId.make('next-run')

      yield* store.append(source, asked('withdrawn'))

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('next'), runId: next },
        { _tag: 'RunPaused', runId: next, reason: 'StreamFailed', message: 'Private failure' },
        { _tag: 'RunEnded', runId: next },
        queued('withdrawn'),
        { _tag: 'InputWithdrawn', inputId: InputId.make('withdrawn') },
      ])

      expect(yield* status).toMatchObject({
        threads: [
          {
            status: 'Done',
            requests: [
              { request: 'request-job', status: 'taken_over' },
              { request: 'request-next', status: 'paused' },
              { request: 'request-withdrawn', status: 'cancelled' },
            ],
          },
        ],
      })

      const plan = yield* Effect.flatMap(SqlClient.SqlClient, plans).pipe(
        Effect.provide(threadDatabaseReader(database)),
      )

      expect(plan.join('\n')).toContain('thread_events_requests')
      expect(threadScans(plan)).toEqual([])
    }),
  ))

const waiting = (name: string, shownToPeers: string) => {
  const state = { status: 'Running', waitingFor: [name] }

  return {
    sidebar: { ...state, alert: null },
    detail: { ...state, alert: null },
    status: { threads: [{ ...state, waitingFor: [shownToPeers] }] },
  }
}

const viewsOf = ({ authority, call, database }: Effect.Success<typeof fixture>) =>
  Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const workspace = yield* reader.readWorkspace()

    return {
      sidebar: workspace.threads.find(({ id }) => id === target),
      detail: yield* reader.GetThread({ id: target }),
      status: yield* call('thread_status', { threads: [target] }),
    }
  }).pipe(Effect.provide(localWorkspace(database, authority)))

test('the sidebar, the thread and thread_status agree after a request run fails or is stopped', () =>
  run(
    Effect.gen(function* () {
      const context = yield* fixture
      const { create, store } = context
      const recipient = ThreadId.make('recipient')
      const sending = RunId.make('sending')
      const failed = RunId.make('failed')
      const stopped = RunId.make('stopped')

      yield* create(recipient)

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('start'), runId: sending },
        { ...sent(sending, recipient, 'review'), title: 'API review' },
        ended(sending),
        ...fromPeer(InputId.make('first'), failed),
        {
          _tag: 'RunEnded',
          runId: failed,
          failure: { reason: 'OutputLimitReached', message: 'Incomplete.' },
        },
      ])

      expect(yield* viewsOf(context)).toMatchObject(waiting('API review', recipient))

      yield* store.appendBatch(target, [
        ...fromPeer(InputId.make('second'), stopped),
        { _tag: 'RunCancelled', runId: stopped },
      ])

      const idle = yield* viewsOf(context)

      expect(idle).toMatchObject({
        sidebar: { status: 'Idle' },
        detail: { status: 'Idle' },
        status: { threads: [{ status: 'Idle' }] },
      })

      expect(JSON.stringify(idle)).not.toContain('waitingFor')

      const skipped = RunId.make('skipped')

      yield* store.appendBatch(target, [
        ...fromPeer(InputId.make('third'), skipped),
        {
          _tag: 'RunEnded',
          runId: skipped,
          failure: { reason: 'OutputLimitReached', message: 'Incomplete.' },
        },
      ])

      const held = yield* viewsOf(context)

      expect(held).toMatchObject({
        sidebar: { status: 'Failed' },
        detail: { status: 'Failed' },
        status: { threads: [{ status: 'Failed' }] },
      })

      expect(JSON.stringify(held)).not.toContain('waitingFor')
    }),
  ))

test('the sidebar, the thread and thread_status agree on what a sender waits for until its outcome runs', () =>
  run(
    Effect.gen(function* () {
      const context = yield* fixture
      const { create, store, threads } = context
      const recipient = ThreadId.make('recipient')
      const runId = RunId.make('sending')
      const request = InputId.make('review')
      const wake = InputId.make('outcome:review')
      const woken = RunId.make('woken')

      yield* create(recipient)

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('start'), runId },
        {
          _tag: 'ThreadRequested',
          runId,
          toolCallId: ToolCallId.make('send'),
          target: recipient,
          request,
          text: 'Review.',
          title: 'API review',
          notify: true,
        },
        { _tag: 'RunEnded', runId },
      ])

      const views = viewsOf(context)

      const sent = yield* views

      expect(sent).toMatchObject(waiting('API review', recipient))
      expect(sent.detail).not.toHaveProperty('runId')

      yield* threads.organization.rename(recipient, 'Client')

      yield* store.append(target, { _tag: 'ThreadRequestClosed', request, status: 'completed' })

      expect(yield* views).toMatchObject(waiting('Client', 'Client'))

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: wake, runId: woken },
        { _tag: 'RunEnded', runId: woken },
      ])

      const finished = yield* views

      expect(finished).toMatchObject({
        sidebar: { status: 'Done', alert: { kind: 'Done' } },
        detail: { status: 'Done', alert: { kind: 'Done' } },
        status: { threads: [{ status: 'Done' }] },
      })

      expect(finished.detail).not.toHaveProperty('waitingFor')
    }),
  ))

test('other threads see only the saved titles of the recipients that they can reach', () =>
  run(
    Effect.gen(function* () {
      const context = yield* fixture
      const { call, create, source, store, threads } = context
      const runId = RunId.make('sending')
      const titled = ThreadId.make('titled')
      const untitled = ThreadId.make('untitled')
      const hidden = ThreadId.make('hidden')

      for (const id of [titled, untitled, hidden]) {
        yield* create(id)

        yield* store.appendBatch(id, [
          ...startedInput(InputId.make('first-' + id), RunId.make('run-' + id)),
          ended(RunId.make('run-' + id)),
        ])
      }

      yield* threads.organization.rename(titled, 'Client')

      yield* threads.organization.rename(hidden, 'Secret plan')

      yield* threads.archives.archive(hidden, 5)

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('start'), runId },
        sent(runId, titled, 'one'),
        sent(runId, untitled, 'two'),
        sent(runId, hidden, 'three'),
        ended(runId),
      ])

      const waitingFor = ['Another thread', 'Client', 'untitled']
      const shown = { threads: [{ id: target, waitingFor }] }

      expect(yield* call('thread_status', { threads: [target] })).toMatchObject(shown)

      const listed = yield* call('threads', { status: 'Running' })

      expect(listed).toMatchObject(shown)
      expect(JSON.stringify(listed)).not.toContain('Start')

      const { sidebar } = yield* viewsOf(context)

      expect(sidebar?.waitingFor).toEqual(['Client', 'Secret plan', 'Start'])
      expect(source).not.toBe(target)
    }),
  ))

test.each([
  { text: '\n\t Check the API.\r\n\nThe token is in the vault.', name: 'Check the API.\r' },
  { text: 'a'.repeat(130), name: 'a'.repeat(120) },
])('a sender names an untitled recipient as the sidebar list does', ({ text, name }) =>
  run(
    Effect.gen(function* () {
      const context = yield* fixture
      const { create, database, store } = context
      const runId = RunId.make('sending')
      const recipient = ThreadId.make('recipient')
      const inputId = InputId.make('first')

      yield* create(recipient)

      yield* store.appendBatch(recipient, [
        {
          _tag: 'InputQueued',
          inputId,
          text,
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId, runId: RunId.make('first') },
        ended(RunId.make('first')),
      ])

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('start'), runId },
        sent(runId, recipient, 'review'),
        ended(runId),
      ])

      const { threads } = yield* WorkspaceReader.use((reader) => reader.readWorkspace()).pipe(
        Effect.provide(localWorkspace(database, context.authority)),
      )

      expect(threads.find(({ id }) => id === recipient)?.title).toBe(name)
      expect(threads.find(({ id }) => id === target)?.waitingFor).toEqual([name])
    }),
  ),
)

test('the sidebar and the thread still name a recipient when the title projection is missing', () =>
  run(
    Effect.gen(function* () {
      const context = yield* fixture
      const { create, database, store } = context
      const runId = RunId.make('sending')
      const recipient = ThreadId.make('recipient')

      yield* create(recipient)

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('start'), runId },
        sent(runId, recipient, 'review'),
        ended(runId),
      ])

      using db = new Database(database)

      db.exec('DROP TABLE thread_workspace_state')

      const views = yield* Effect.gen(function* () {
        const reader = yield* WorkspaceReader
        const { threads } = yield* reader.readWorkspace()

        return [threads.find(({ id }) => id === target), yield* reader.GetThread({ id: target })]
      }).pipe(Effect.provide(localWorkspace(database, context.authority)))

      const expected = { status: 'Running', waitingFor: ['recipient'] }

      expect(views).toMatchObject([expected, expected])
    }),
  ))

test('reports a request that is sent and delivered while its target is being read', () =>
  run(
    Effect.gen(function* () {
      const { source, call, store } = yield* fixture
      const request = InputId.make('late')
      let sent = false

      const deliver = Effect.gen(function* () {
        yield* store.append(source, {
          _tag: 'ThreadRequested',
          runId: RunId.make('sender'),
          toolCallId: ToolCallId.make('send'),
          request,
          target,
          text: 'Private task',
          notify: false,
        })

        yield* store.append(target, {
          _tag: 'InputQueued',
          inputId: request,
          text: 'Private task',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
          origin: { thread: source, request, kind: 'Request' },
        })
      })

      const deliverDuringRead: Statement.Transformer = (statement) => {
        if (sent || !statement.compile()[0].includes("'InputWithdrawn'")) {
          return Effect.succeed(statement)
        }

        sent = true

        return deliver.pipe(
          Effect.provideService(Statement.CurrentTransformer, undefined),
          Effect.orDie,
          Effect.as(statement),
        )
      }

      expect(
        yield* call('thread_status', { threads: [target] }).pipe(
          Effect.provideService(Statement.CurrentTransformer, deliverDuringRead),
        ),
      ).toMatchObject({ threads: [{ requests: [{ request: 'late', status: 'queued' }] }] })

      expect(sent).toBe(true)
    }),
  ))

test('merges undelivered and closed sender requests with live progress without disclosing content', () =>
  run(
    Effect.gen(function* () {
      const { source, authority, project, call, store } = yield* fixture
      const request = InputId.make('pending')
      const closed = InputId.make('closed')

      const intent = {
        _tag: 'ThreadRequested',
        runId: RunId.make('sender'),
        toolCallId: ToolCallId.make('send'),
        request,
        target,
        text: 'Private task',
        notify: false,
      } as const

      yield* store.appendBatch(source, [
        intent,
        { ...intent, request: closed, toolCallId: ToolCallId.make('prior') },
        {
          _tag: 'ThreadRequestClosed',
          request: closed,
          status: 'completed',
          answer: 'Private answer',
        },
        {
          ...intent,
          target: peer,
          request: InputId.make('other'),
          toolCallId: ToolCallId.make('other'),
        },
      ])

      const status = call('thread_status', { threads: [target] })

      const expected = (state: string, progress: string) => ({
        threads: [
          {
            id: target,
            location: project,
            pinned: false,
            status: state,
            ...observed,
            requests: [
              { request: 'pending', status: progress },
              { request: 'closed', status: 'completed' },
            ],
          },
        ],
      })

      expect(yield* status).toEqual(expected('Idle', 'queued'))

      const runId = RunId.make('recipient')

      yield* store.appendBatch(target, [
        {
          _tag: 'InputQueued',
          inputId: request,
          text: 'Private task',
          origin: { thread: source, request, kind: 'Request' },
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId: request, runId },
      ])

      expect(yield* authority.withOwnership(target, (owner) => owner.trackRun(status))).toEqual(
        expected('Running', 'running'),
      )

      yield* store.append(target, { _tag: 'RunEnded', runId })

      expect(yield* status).toEqual(expected('Done', 'completed'))
    }),
  ))

const opened = (sessionId: number, name: string, run: RunId) =>
  ({
    _tag: 'CommandSessionOpened',
    runId: run,
    sessionId,
    background: {
      id: sessionId,
      name,
      command: 'true',
      completion: 'resume',
      status: 'running',
      startedAt: 1,
      lastLine: '',
    },
  }) as const

test('reports a request that a background wait holds open as running and names its own wait', () =>
  run(
    Effect.gen(function* () {
      const { source, call, store } = yield* fixture
      const request = InputId.make('pending')
      const runId = RunId.make('recipient')
      const followUp = InputId.make('follow-up')
      const input = { delivery: 'FollowUp', attachments: [], mentions: [], text: '' } as const

      yield* store.append(source, {
        _tag: 'ThreadRequested',
        runId: RunId.make('sender'),
        toolCallId: ToolCallId.make('send'),
        request,
        target,
        text: 'Private task',
        notify: false,
      })

      yield* store.appendBatch(target, [
        {
          ...input,
          _tag: 'InputQueued',
          inputId: request,
          origin: { thread: source, request, kind: 'Request' },
        },
        { _tag: 'InputAccepted', inputId: request, runId },
        opened(1, 'Deploy', runId),
        opened(2, 'Private job', RunId.make('earlier')),
        { _tag: 'RunEnded', runId, waits: [{ id: 1, runId }] },
      ])

      const status = Effect.map(
        call('thread_status', { threads: [target] }),
        Schema.decodeUnknownSync(
          Schema.Struct({ threads: Schema.Array(Schema.Struct({ requests: Schema.Json })) }),
        ),
      )

      expect((yield* status).threads).toEqual([
        { requests: [{ request, status: 'running', waitingFor: ['Deploy'] }] },
      ])

      yield* store.acknowledgeWait(target, 1)

      expect((yield* status).threads).toEqual([{ requests: [{ request, status: 'cancelled' }] }])

      const next = RunId.make('continuation')

      yield* store.appendBatch(target, [
        {
          ...input,
          _tag: 'InputQueued',
          inputId: followUp,
          continuation: true,
          background: [{ id: 1, status: 'completed' }],
        },
        { _tag: 'InputAccepted', inputId: followUp, runId: next },
        { _tag: 'RunEnded', runId: next },
      ])

      expect((yield* status).threads).toEqual([{ requests: [{ request, status: 'completed' }] }])
    }),
  ))

test('reports a thread that is placed during the read once, from its own row', () =>
  run(
    Effect.gen(function* () {
      const { call, create, store, source, project } = yield* fixture
      const late = ThreadId.make('late')
      const request = InputId.make('start')
      let placing = true

      yield* store.append(source, {
        _tag: 'ThreadRequested',
        runId: RunId.make('sender'),
        toolCallId: ToolCallId.make('start'),
        request,
        target: late,
        text: 'Private task',
        notify: false,
        title: 'Late',
      })

      const status = call('thread_status', { threads: [late] })
      const requests = [{ request, status: 'queued' }]

      expect(yield* status).toEqual({ threads: [{ id: late, status: 'Unavailable', requests }] })

      const placed = yield* status.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.gen(function* () {
            if (placing && statement.compile()[0].includes('thread_events_requests')) {
              placing = false

              yield* create(late).pipe(Effect.orDie)
            }

            return statement
          }),
        ),
      )

      expect(placing).toBe(false)

      expect(placed).toEqual({
        threads: [
          { id: late, location: project, pinned: false, status: 'Idle', requests, ...observed },
        ],
      })
    }),
  ))

test('a parked wait counts as live and a compressed wait result ends it without decoding content', () =>
  run(
    Effect.gen(function* () {
      const { call, store, project } = yield* fixture
      const runId = RunId.make('waiting')
      const toolCallId = ToolCallId.make('collect')
      const status = call('thread_status', { threads: [target] })
      const row = { id: target, location: project, pinned: false, requests: [], ...observed }

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', inputId: InputId.make('task'), runId },
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('answer'),
          item: {
            _tag: 'ToolCall',
            name: 'wait_thread',
            toolCallId,
            arguments: { request: 'outbound' },
          },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId },
      ])

      expect(yield* status).toEqual({ threads: [{ ...row, status: 'Running' }] })
      expect(yield* call('threads', {})).toMatchObject({ threads: [{ status: 'Running' }] })

      yield* store.append(target, {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: 'Private wait result'.repeat(300) },
      })

      expect(yield* status).toEqual({ threads: [{ ...row, status: 'Failed' }] })
      expect(yield* call('threads', {})).toMatchObject({ threads: [{ status: 'Failed' }] })
    }),
  ))

test('edits only groups of its own project and publishes every affected thread', () =>
  run(
    Effect.gen(function* () {
      const { call, source, coordination, collaborate, changes, project } = yield* fixture
      const inboxes = [yield* changes.subscribe(source), yield* changes.subscribe(target)]
      const create = { action: 'create', name: 'Client', threads: [source, target] }

      expect(
        yield* Effect.flip(call('group_threads', { ...create, threads: [target, peer] })),
      ).toMatchObject(denied)

      yield* collaborate(false)

      expect(yield* Effect.flip(call('group_threads', create))).toMatchObject(denied)

      yield* collaborate(true)

      yield* call('group_threads', create)

      for (const inbox of inboxes) {
        expect(yield* inbox.take.pipe(Effect.timeout('5 seconds'))).toEqual(
          new Set(['Interactive']),
        )
      }

      const { groups } = yield* coordination.get(project)

      expect(groups).toMatchObject([{ name: 'Client', threads: [source, target].toSorted() }])

      yield* call('group_threads', {
        action: 'ungroup',
        group: groups[0]?.id ?? 'missing',
        threads: [source, target],
      })

      expect((yield* coordination.get(project)).groups).toEqual([])
    }),
  ))

test('an agent cannot end a room with posts even with the correct confirmation', () =>
  run(
    Effect.gen(function* () {
      const { call, source, database, coordination, project } = yield* fixture
      using db = new Database(database)

      seedRoom(db, project, [target], 1)

      seedRoom(db, project, [source], 0, { id: 'web', name: 'Web' })

      const edit = { group: 'api', threads: [target] }
      const forged = { ...edit, deletesRooms: [{ group: 'api', room: 'room-api', sequence: 1 }] }

      expect(
        yield* Effect.flip(call('group_threads', { action: 'ungroup', ...edit })),
      ).toMatchObject({
        _tag: 'ToolFailure',
        message:
          'This would delete the log of the room of the group. Only the user can do that. Nothing was changed.',
      })

      expect(
        yield* Effect.flip(call('group_threads', { action: 'ungroup', ...forged })),
      ).toMatchObject(denied)

      expect(
        yield* Effect.flip(coordination.manageGroup(source, { action: 'ungroup', ...forged })),
      ).toMatchObject({
        _tag: 'RoomLogKept',
      })

      yield* call('group_threads', { action: 'remove', threads: [source] })

      expect((yield* coordination.get(project)).groups).toEqual([
        { id: 'api', name: 'API', threads: [target] },
      ])

      expect(db.query('SELECT group_id FROM rooms').all()).toEqual([{ group_id: 'api' }])
      expect(db.query('SELECT room FROM room_posts').all()).toEqual([{ room: 'room-api' }])
    }),
  ))

test.each([{ action: 'rename', title: 'Client update' }, { action: 'pin' }])(
  'refuses to $action when collaboration is turned off just before the write',
  (edit) =>
    run(
      Effect.gen(function* () {
        const revoked = yield* Deferred.make<Effect.Effect<void>>()

        const { call, collaborate, database, authority } = yield* manageable(
          Effect.flatten(Deferred.await(revoked)),
        )

        yield* Deferred.succeed(revoked, collaborate(false))

        const read = WorkspaceReader.use((reader) => reader.GetThread({ id: target })).pipe(
          Effect.provide(localWorkspace(database, authority)),
        )

        const before = yield* read

        expect(
          yield* Effect.flip(call('organize_thread', { ...edit, thread: target })),
        ).toMatchObject(denied)

        expect(yield* read).toEqual(before)
      }),
    ),
)

test('refuses an archive when collaboration is turned off while waiting for worktree access', () =>
  run(
    Effect.gen(function* () {
      const { call, collaborate, changes, threads, worktrees, archiving } = yield* fixture

      const pending = yield* worktrees.shared(
        Effect.gen(function* () {
          const archive = yield* call('organize_thread', {
            action: 'archive',
            thread: target,
          }).pipe(Effect.forkChild())

          yield* Deferred.await(archiving)

          yield* collaborate(false)

          return archive
        }),
      )

      expect(yield* Effect.flip(Fiber.join(pending))).toMatchObject(denied)
      expect(yield* threads.find(target)).toMatchObject({ value: { archivedAt: null } })
      expect(changes.archiveRevision()).toBe(0)
    }),
  ))

test('organizes only threads of the same project and publishes confirmed archive', () =>
  run(
    Effect.gen(function* () {
      const { call, changes, database, authority } = yield* fixture

      const pin = call('organize_thread', { action: 'pin', thread: target })

      yield* call('organize_thread', { action: 'rename', thread: target, title: 'Client update' })

      const detail = yield* WorkspaceReader.use((reader) => reader.GetThread({ id: target })).pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      expect(detail.title).toBe('Client update')

      expect(
        yield* Effect.flip(call('organize_thread', { action: 'archive', thread: peer })),
      ).toMatchObject(denied)

      yield* pin

      expect(yield* call('threads', {})).toMatchObject({ threads: [{ id: target, pinned: true }] })

      yield* call('organize_thread', { action: 'unpin', thread: target })

      expect(yield* call('threads', {})).toMatchObject({ threads: [{ id: target, pinned: false }] })

      const revision = changes.archiveRevision()

      yield* call('organize_thread', { action: 'archive', thread: target })

      expect(changes.archiveRevision()).toBeGreaterThan(revision)
      expect(yield* call('threads', {})).toEqual({ threads: [] })
      expect(yield* Effect.flip(pin)).toMatchObject(denied)
    }),
  ))

test('restricts lifecycle tools to permitted targets, actions and explicit observations', () =>
  run(
    Effect.gen(function* () {
      const { call } = yield* fixture
      const complete = { thread: target, action: 'complete', sequence: 0, revision: null }

      for (const args of [
        { ...complete, thread: peer },
        { thread: target, action: 'complete', sequence: 0 },
        { thread: target, action: 'complete', revision: null },
        { ...complete, action: 'snooze' },
        { ...complete, action: 'automatic' },
        { ...complete, action: 'read' },
        { ...complete, source: peer },
      ]) {
        expect(yield* Effect.flip(call('organize_thread', args))).toMatchObject(denied)
      }

      yield* call('organize_thread', { action: 'pin', thread: target })

      expect(yield* call('threads', {})).toMatchObject({
        threads: [{ id: target, pinned: true, canComplete: false, canReopen: false }],
      })

      expect(yield* Effect.flip(call('organize_thread', complete))).toMatchObject(denied)
    }),
  ))

test('completes and reopens only with the observed event sequence and lifecycle revision', () =>
  run(
    Effect.gen(function* () {
      const { call, changes, project, store } = yield* fixture
      const row = { id: target, location: project, pinned: false, status: 'Idle' }
      const active = { ...row, lifecycle: 'Active', canComplete: true, canReopen: false }
      const complete = { thread: target, action: 'complete', sequence: 0, revision: null }

      expect(yield* call('threads', {})).toEqual({
        threads: [{ ...active, revision: null, sequence: 0 }],
      })

      const inputId = InputId.make('withdrawn')

      yield* store.appendBatch(target, [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Private input',
          delivery: 'FollowUp',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputWithdrawn', inputId },
      ])

      expect(yield* Effect.flip(call('organize_thread', complete))).toMatchObject(denied)

      const status = call('thread_status', { threads: [target] })

      expect(yield* status).toEqual({
        threads: [{ ...active, revision: null, sequence: 2, requests: [] }],
      })

      const watcher = yield* changes.subscribeWorkspace(() => false)

      expect(yield* call('organize_thread', { ...complete, sequence: 2 })).toEqual({
        thread: target,
        action: 'complete',
      })

      expect(yield* watcher.take).toEqual(new Set(['Interactive']))
      expect(yield* call('threads', { lifecycle: 'Active' })).toEqual({ threads: [] })

      const listed = yield* call('threads', { lifecycle: 'Completed' })

      const observed = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          threads: Schema.Tuple([Schema.Struct({ revision: Schema.NonEmptyString })]),
        }),
      )(listed)

      const { revision } = observed.threads[0]

      expect(listed).toEqual({
        threads: [
          {
            ...row,
            lifecycle: 'Completed',
            revision,
            sequence: 2,
            canComplete: false,
            canReopen: true,
          },
        ],
      })

      const reopen = { thread: target, action: 'reopen', sequence: 2, revision }

      expect(
        yield* Effect.flip(call('organize_thread', { ...reopen, revision: null })),
      ).toMatchObject(denied)

      yield* call('organize_thread', reopen)

      expect(yield* watcher.take).toEqual(new Set(['Interactive']))

      expect(yield* status).toEqual({
        threads: [{ ...active, revision: expect.any(String), sequence: 2, requests: [] }],
      })

      expect(
        yield* Effect.flip(call('organize_thread', { ...complete, sequence: 2 })),
      ).toMatchObject(denied)
    }),
  ))

test('filters by group and live status before limiting and protects unseen results', () =>
  run(
    Effect.gen(function* () {
      const { call, create, coordination, project, store } = yield* fixture
      const runId = RunId.make('unseen')
      const colleague = ThreadId.make('colleague')

      yield* create(colleague)

      yield* store.appendBatch(colleague, [
        { _tag: 'InputAccepted', inputId: InputId.make('private'), runId },
        { _tag: 'RunEnded', runId },
      ])

      const { groups } = yield* coordination.group({
        project,
        action: 'create',
        threads: [colleague],
        name: 'API',
      })

      const group = groups[0]?.id ?? 'missing'
      const filtered = call('threads', { group, status: 'Done', lifecycle: 'Active' })

      const unseen = {
        id: colleague,
        location: project,
        pinned: false,
        status: 'Done',
        group: { id: group, name: 'API' },
        lifecycle: 'Active',
        sequence: 2,
        revision: null,
        canComplete: false,
        canReopen: false,
      }

      expect(yield* filtered).toEqual({ threads: [unseen] })
      expect(yield* call('threads', { status: 'Done', limit: 1 })).toEqual({ threads: [unseen] })
      expect(yield* call('threads', { group: null, status: 'Done' })).toEqual({ threads: [] })
      expect(yield* call('threads', { group, status: 'Idle' })).toEqual({ threads: [] })

      const complete = { thread: colleague, action: 'complete', sequence: 2, revision: null }

      expect(yield* Effect.flip(call('organize_thread', complete))).toMatchObject(denied)
      expect(yield* filtered).toEqual({ threads: [unseen] })
    }),
  ))
