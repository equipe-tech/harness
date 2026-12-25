import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  trackThreadRun,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Schema } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import { recordPlans, threadScans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import { makeCoordinationOperations } from './coordination-operations.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadOrganization, threadOrganizationLayer } from './thread-organization.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const target = ThreadId.make('client')
const peer = ThreadId.make('private-peer')
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const denied = { _tag: 'ToolFailure' }

const manageable = Effect.fnUntraced(function* (beforeWrite: Effect.Effect<void> = Effect.void) {
  const { database, cwd: project, id: source } = yield* threadProject
  const catalog = threadCatalogLayer(database)
  const archiving = yield* Deferred.make<void>()

  const services = yield* Layer.build(
    Layer.mergeAll(
      threadArchiveLayer(database).pipe(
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

  for (const id of [target, peer]) {
    yield* threads.create({
      cwd: project,
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
      systemPrompt: '',
      startId: id,
    })
  }

  const changes = makeThreadChanges()

  const organization = Context.get(services, ThreadOrganization)

  const execute = makeCoordinationOperations(
    database,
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
  const manage = { project, change: { _tag: 'Grant', field: 'manage', checked: true } } as const

  yield* coordination.set({ project, change: { _tag: 'Grant', field: 'enabled', checked: true } })

  yield* coordination.set({ project, change: { _tag: 'Grant', field: 'results', checked: true } })

  yield* coordination.set({ project, change: { _tag: 'Recipient', thread: target, checked: true } })

  const worktrees = Context.get(services, WorktreeReclaim)

  return {
    database,
    project,
    source,
    changes,
    call,
    coordination,
    manage,
    threads,
    store,
    worktrees,
    archiving,
  }
})

const fixture = manageable()

test('searches only eligible metadata and hides titles and title-derived groups without full history', () =>
  run(
    Effect.gen(function* () {
      const { call, project, source, coordination, threads } = yield* fixture

      yield* threads.organization.rename(source, 'Sender title')

      yield* threads.organization.rename(target, 'Public contract')

      yield* threads.organization.rename(peer, 'Private contract')

      yield* coordination.started(source, target)

      const group = (yield* coordination.get(project)).groups[0]
      const groupId = group?.id ?? 'missing'

      expect(group?.name).toBe('Sender title')

      yield* coordination.group({
        project,
        group: groupId,
        action: 'rename',
        name: 'Sender title',
        icon: 'bolt',
      })

      const listed = {
        id: target,
        location: project,
        status: 'Idle',
        pinned: false,
        group: { id: groupId },
      }

      expect(yield* call('threads', {})).toEqual({ threads: [listed] })
      expect(yield* call('threads', { query: 'contract' })).toEqual({ threads: [] })

      expect(yield* Effect.flip(call('thread_status', { threads: [target, peer] }))).toMatchObject(
        denied,
      )

      const share = (history: 'User' | 'All', enabled = true) =>
        Effect.gen(function* () {
          const { version } = yield* threads.memory.read(project)

          yield* threads.memory.update({
            project,
            version,
            change: { _tag: 'Configure', policy: { enabled, history, workers: false } },
          })
        })

      yield* share('User')

      expect(yield* call('threads', { query: 'title' })).toEqual({ threads: [] })

      yield* share('All')

      expect(yield* call('threads', { query: 'CONTRACT' })).toEqual({
        threads: [
          {
            ...listed,
            title: 'Public contract',
            group: { id: groupId, name: 'Sender title', icon: 'bolt' },
          },
        ],
      })

      yield* share('All', false)

      expect(yield* call('threads', {})).toEqual({ threads: [listed] })
    }),
  ))

test('reports only caller request progress, never questions, notifications or later runs', () =>
  run(
    Effect.gen(function* () {
      const { source, database, project, call, store } = yield* fixture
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
            requests: [
              { request: 'request-job', status: progress },
              { request: 'request-next', status: 'queued' },
            ],
          },
        ],
      })

      expect(yield* trackThreadRun(database, target, status)).toEqual(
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
      const { source, database, project, call, store } = yield* fixture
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

      expect(yield* trackThreadRun(database, target, status)).toEqual(
        expected('Running', 'running'),
      )

      yield* store.append(target, { _tag: 'RunEnded', runId })

      expect(yield* status).toEqual(expected('Done', 'completed'))
    }),
  ))

test('a parked wait counts as live and a compressed wait result ends it without decoding content', () =>
  run(
    Effect.gen(function* () {
      const { call, store, project } = yield* fixture
      const runId = RunId.make('waiting')
      const toolCallId = ToolCallId.make('collect')
      const status = call('thread_status', { threads: [target] })
      const row = { id: target, location: project, pinned: false, requests: [] }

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

test('requires management and every affected group member before editing or publishing', () =>
  run(
    Effect.gen(function* () {
      const { call, project, coordination, manage, changes } = yield* fixture
      const create = { action: 'create', name: 'Proposed', threads: [target] }

      expect(yield* Effect.flip(call('group_threads', create))).toMatchObject(denied)

      const { groups } = yield* coordination.group({
        ...create,
        action: 'create',
        project,
        threads: [target, peer],
      })

      const group = groups[0]?.id ?? 'missing'

      yield* coordination.set(manage)

      const ungroup = { action: 'ungroup', group, threads: [target, peer] }
      const rename = { action: 'rename', group, name: 'Changed' }
      const move = { ...create, expectedMemberships: [{ thread: target, group }] }

      expect(yield* Effect.flip(call('group_threads', move))).toMatchObject(denied)
      expect(yield* Effect.flip(call('group_threads', rename))).toMatchObject(denied)
      expect(yield* Effect.flip(call('group_threads', ungroup))).toMatchObject(denied)

      expect((yield* coordination.get(project)).groups).toEqual(groups)

      yield* coordination.set({
        project,
        change: { _tag: 'Recipient', thread: peer, checked: true },
      })

      const watcher = yield* changes.subscribeWorkspace(() => false)

      yield* call('group_threads', rename)

      expect(yield* watcher.take).toEqual(new Set(['Interactive']))

      expect((yield* coordination.get(project)).groups).toMatchObject([
        { id: group, name: 'Changed' },
      ])

      expect(
        yield* Effect.flip(call('group_threads', { action: 'ungroup', group, threads: [target] })),
      ).toMatchObject(denied)

      yield* call('group_threads', ungroup)

      expect((yield* coordination.get(project)).groups).toEqual([])
    }),
  ))

test.each([{ action: 'rename', title: 'Client update' }, { action: 'pin' }])(
  'refuses to $action when management is revoked just before the write',
  (edit) =>
    run(
      Effect.gen(function* () {
        const revoked = yield* Deferred.make<Effect.Effect<void>>()

        const { call, manage, coordination, database } = yield* manageable(
          Effect.flatten(Deferred.await(revoked)),
        )

        yield* coordination.set(manage)

        yield* Deferred.succeed(
          revoked,
          coordination
            .set({ ...manage, change: { ...manage.change, checked: false } })
            .pipe(Effect.orDie, Effect.asVoid),
        )

        const read = WorkspaceReader.use((reader) => reader.GetThread({ id: target })).pipe(
          Effect.provide(localWorkspace(database)),
        )

        const before = yield* read

        expect(
          yield* Effect.flip(call('organize_thread', { ...edit, thread: target })),
        ).toMatchObject(denied)

        expect(yield* read).toEqual(before)
      }),
    ),
)

test('refuses an archive when management is revoked while waiting for worktree access', () =>
  run(
    Effect.gen(function* () {
      const { call, manage, coordination, changes, threads, worktrees, archiving } = yield* fixture

      yield* coordination.set(manage)

      const pending = yield* worktrees.shared(
        Effect.gen(function* () {
          const archive = yield* call('organize_thread', {
            action: 'archive',
            thread: target,
          }).pipe(Effect.forkChild())

          yield* Deferred.await(archiving)

          yield* coordination.set({ ...manage, change: { ...manage.change, checked: false } })

          return archive
        }),
      )

      expect(yield* Effect.flip(Fiber.join(pending))).toMatchObject(denied)
      expect(yield* threads.find(target)).toMatchObject({ value: { archivedAt: null } })
      expect(changes.archiveRevision()).toBe(0)
    }),
  ))

test('organizes only eligible peers under a current grant and publishes confirmed archive', () =>
  run(
    Effect.gen(function* () {
      const { call, manage, coordination, changes, database } = yield* fixture

      const pin = call('organize_thread', { action: 'pin', thread: target })

      expect(yield* Effect.flip(pin)).toMatchObject(denied)

      yield* coordination.set(manage)

      yield* call('organize_thread', { action: 'rename', thread: target, title: 'Client update' })

      const detail = yield* WorkspaceReader.use((reader) => reader.GetThread({ id: target })).pipe(
        Effect.provide(localWorkspace(database)),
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
      const { call, coordination, manage } = yield* fixture
      const complete = { thread: target, action: 'complete', sequence: 0, revision: null }

      expect(yield* Effect.flip(call('organize_thread', complete))).toMatchObject(denied)

      yield* coordination.set(manage)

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
      const { call, changes, coordination, manage, project, store } = yield* fixture
      const row = { id: target, location: project, pinned: false, status: 'Idle' }
      const active = { ...row, lifecycle: 'Active', canComplete: true, canReopen: false }
      const complete = { thread: target, action: 'complete', sequence: 0, revision: null }

      yield* coordination.set(manage)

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

test('filters permitted groups and live status before limiting and protects unseen results', () =>
  run(
    Effect.gen(function* () {
      const { call, coordination, manage, project, store } = yield* fixture
      const runId = RunId.make('unseen')

      yield* store.appendBatch(peer, [
        { _tag: 'InputAccepted', inputId: InputId.make('private'), runId },
        { _tag: 'RunEnded', runId },
      ])

      const { groups } = yield* coordination.group({
        project,
        action: 'create',
        threads: [peer],
        name: 'Private group',
      })

      const group = groups[0]?.id ?? 'missing'
      const filtered = call('threads', { group, status: 'Done', lifecycle: 'Active' })

      yield* coordination.set(manage)

      expect(yield* filtered).toEqual({ threads: [] })

      yield* coordination.set({
        project,
        change: { _tag: 'Recipient', thread: peer, checked: true },
      })

      const unseen = {
        id: peer,
        location: project,
        pinned: false,
        status: 'Done',
        group: { id: group },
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

      const complete = { thread: peer, action: 'complete', sequence: 2, revision: null }

      expect(yield* Effect.flip(call('organize_thread', complete))).toMatchObject(denied)
      expect(yield* filtered).toEqual({ threads: [unseen] })

      yield* coordination.set({ ...manage, change: { ...manage.change, checked: false } })

      expect(yield* filtered).toEqual({ threads: [] })

      expect(yield* call('threads', { group })).toEqual({
        threads: [
          { id: peer, location: project, pinned: false, status: 'Done', group: { id: group } },
        ],
      })
    }),
  ))
