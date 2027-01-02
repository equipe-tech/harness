import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { notificationId } from '@harness/agent-loop/request-waits'
import { StandingOrders } from '@harness/agent-loop/standing-orders'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stubModel,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { captainActions } from './captain-handlers.ts'
import { git } from './git-checkout.ts'
import { requestId } from './request-intent.ts'
import { createThread, pollUntil, run, tagged, threadProject } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { attemptOutcomes, requestServer, runsEnded, views } from './thread-requests.fixture.ts'
import { makeThreadWatches } from './thread-watches.ts'
import { unavailable } from './workspace-unavailable.ts'

const appointment = (project: string, inputId = 'captain') => ({
  project,
  text: 'Plan the release.',
  inputId: InputId.make(inputId),
  model: 'stub',
  thinking: 'low',
  speed: 'standard',
})

const server = Effect.gen(function* () {
  const project = yield* threadProject

  const provider = scriptedProvider(
    Array.from({ length: 24 }, () => () => Stream.make(assistantText('Ready.'), responseEnded())),
    [{ ...stubModel, contextWindow: 200_000 }],
  )

  const service = yield* requestServer(project.database, project.directory, provider)

  return { ...project, ...service, actions: service.creation.captain, provider }
})

test('commits the compatibility event and first input once, without a startup reservation', () =>
  run(
    Effect.gen(function* () {
      const { cwd, actions, creation, catalog, store, database, execution } = yield* server
      const request = appointment(cwd)

      const [id, repeated] = yield* Effect.all(
        [actions.appoint(request), actions.appoint(request)],
        { concurrency: 2 },
      )

      expect(repeated).toBe(id)

      const events = yield* store.read(id)

      expect(events.slice(0, 2)).toMatchObject([
        { _tag: 'CaptainAppointed', sequence: 1 },
        { _tag: 'InputQueued', sequence: 2, text: request.text },
      ])

      expect(yield* catalog.find(id)).toMatchObject({ value: { captain: 'Appointed', cwd } })

      expect(yield* catalog.starts.includes(id)).toBe(false)

      yield* runsEnded({ store, execution }, id, 1)

      const [summary, detail] = yield* views(database, id)

      expect(summary).toMatchObject({ captain: 'Appointed' })
      expect(detail).toMatchObject({ captain: 'Appointed' })

      expect(detail?.timeline).toMatchObject([
        { _tag: 'Message', role: 'User', text: 'Plan the release.' },
        { _tag: 'Message', role: 'Assistant', text: 'Ready.' },
      ])

      expect(
        yield* creation.create({ ...request, checkout: { _tag: 'Current' } }).pipe(Effect.flip),
      ).toMatchObject({ reason: 'InvalidInput' })

      yield* catalog.create({
        cwd,
        systemPrompt: '',
        ...appointment(cwd),
        origin: InputId.make('ordinary'),
      })

      expect(yield* actions.appoint(appointment(cwd, 'ordinary')).pipe(Effect.flip)).toMatchObject({
        reason: 'InvalidInput',
      })

      expect(yield* actions.appoint(appointment(cwd, 'other')).pipe(Effect.flip)).toMatchObject({
        reason: 'CaptainChanged',
      })

      using db = new Database(database)

      expect(
        db.query('SELECT COUNT(*) AS total FROM threads WHERE captain = ?').get('Appointed'),
      ).toEqual({ total: 1 })
    }),
  ))

test('returns a retryable failure for an unreadable first receipt and only retries that input', () =>
  run(
    Effect.gen(function* () {
      const { cwd, catalog, execution, store, database } = yield* server
      const request = appointment(cwd)

      const pending = {
        _tag: 'InputQueued',
        inputId: request.inputId,
        text: request.text,
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      } as const

      using db = new Database(database)

      const update = db.query(
        'UPDATE thread_events SET payload = ? WHERE thread_id = ? AND sequence = 2',
      )

      const continued: Array<ThreadId> = []

      const actions = captainActions(
        catalog,
        {
          ...execution,
          continueRun: (id) =>
            Effect.sync(() => {
              continued.push(id)
            }),
        },
        () =>
          Effect.gen(function* () {
            const id = yield* catalog.captain
              .appoint({
                ...request,
                cwd,
                systemPrompt: '',
                account: null,
                replaces: undefined,
                first: pending,
              })
              .pipe(Effect.mapError(unavailable))

            update.run(JSON.stringify({ ...pending, text: 0 }), id)

            return { id }
          }),
      )

      expect(yield* actions.appoint(request).pipe(Effect.flip)).toMatchObject({
        reason: 'Unavailable',
      })

      const id = yield* catalog.captain.origin(cwd, request.inputId)

      expect(id).toBeString()

      if (!id) {
        return yield* Effect.die('The appointment did not commit.')
      }

      expect(continued).toEqual([])

      update.run(JSON.stringify(pending), id)

      expect(yield* actions.appoint(request)).toBe(id)
      expect(continued).toEqual([id])

      yield* store.appendBatch(id, [
        { _tag: 'InputAccepted', inputId: request.inputId, runId: RunId.make('stopped') },
        { _tag: 'RunCancelled', runId: RunId.make('stopped') },
        { ...pending, inputId: InputId.make('later') },
      ])

      expect(yield* actions.appoint(request)).toBe(id)
      expect(continued).toEqual([id])
    }),
  ))

test('a message sent during the first run of a captain gets an answer', () =>
  run(
    Effect.gen(function* () {
      const { cwd, database, directory } = yield* threadProject
      const opened = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const provider = scriptedProvider(
        [
          () =>
            Stream.fromEffectDrain(
              Effect.andThen(Deferred.succeed(opened, undefined), Deferred.await(release)),
            ).pipe(Stream.concat(Stream.make(assistantText('Planned.'), responseEnded()))),
          () => Stream.make(assistantText('Added.'), responseEnded()),
        ],
        [{ ...stubModel, contextWindow: 200_000 }],
      )

      const { creation, execution, store } = yield* requestServer(database, directory, provider)
      const id = yield* creation.captain.appoint(appointment(cwd))
      const inputId = InputId.make('during-first-run')

      yield* Deferred.await(opened)

      yield* execution.submit({
        id,
        inputId,
        text: 'Add the changelog.',
      })

      yield* Deferred.succeed(release, undefined)

      const events = yield* pollUntil(
        store.read(id),
        (saved) => tagged(saved, 'InputAccepted').length === 2 && !execution.agentBusy(id),
      )

      expect(tagged(events, 'InputAccepted').map((event) => event.inputId)).toEqual([
        InputId.make('captain'),
        inputId,
      ])
    }),
  ))

test('rechecks newly queued messages on replace, archive and delete; the user can withdraw one', () =>
  run(
    Effect.gen(function* () {
      const { cwd, actions, catalog, store, execution, database } = yield* server

      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, id, 1)

      expect(yield* actions.work(id)).toEqual([])

      const inputId = InputId.make('racing-input')

      yield* store.append(id, {
        _tag: 'InputQueued',
        inputId,
        text: 'Please check the agenda.',
        delivery: 'FollowUp',
        attachments: [],
        mentions: [],
      })

      const other = yield* createThread(database, cwd)
      const foreignRun = RunId.make('foreign-run')

      yield* begin(store, other, foreignRun)

      expect(yield* actions.end(id, { _tag: 'Run', runId: foreignRun })).toEqual([
        { _tag: 'Input', inputId, text: 'Please check the agenda.' },
      ])

      expect(tagged(yield* store.read(other), 'RunCancelled')).toEqual([])

      const request = { ...appointment(cwd, 'replacement'), replaces: id }
      const members = yield* catalog.deletions.snapshot(id)

      for (const operation of [
        actions.appoint(request).pipe(Effect.flip),
        catalog.archives.archive(id, 100).pipe(Effect.flip),
        catalog.deletions.remove(id, members, null).pipe(Effect.flip),
      ]) {
        expect(yield* operation).toMatchObject({ reason: 'CaptainHasWork' })
      }

      expect(yield* actions.work(id)).toEqual([
        { _tag: 'Input', inputId, text: 'Please check the agenda.' },
      ])

      expect(yield* actions.end(id, { _tag: 'Input', inputId })).toEqual([])

      expect(yield* actions.end(id, { _tag: 'Input', inputId })).toEqual([])

      {
        using db = new Database(database)

        db.exec(`CREATE TRIGGER reject_replacement BEFORE INSERT ON thread_events
          WHEN json_extract(NEW.payload, '$.inputId') = 'replacement'
          BEGIN SELECT RAISE(ABORT, 'fixture rejected first input'); END`)

        expect(yield* actions.appoint(request).pipe(Effect.flip)).toMatchObject({
          reason: 'Unavailable',
        })

        expect(yield* catalog.find(id)).toMatchObject({ value: { captain: 'Appointed' } })

        expect(
          db.query('SELECT id FROM threads WHERE origin_input = ?').get('replacement'),
        ).toBeNull()

        db.exec('DROP TRIGGER reject_replacement')
      }

      const next = yield* actions.appoint(request)

      expect(next).not.toBe(id)

      expect(yield* catalog.find(id)).toMatchObject({ value: { captain: 'Former' } })

      yield* runsEnded({ store, execution }, next, 1)

      yield* catalog.archives.archive(next, 200)

      yield* catalog.archives.unarchive(next)

      expect(yield* catalog.find(next)).toMatchObject({
        value: { captain: 'Former', archivedAt: null },
      })
    }),
  ))

test('discovers saved running, watching and answered work and never delivers a discarded answer', () =>
  run(
    Effect.gen(function* () {
      const { cwd, actions, store, execution, id: target, database } = yield* server
      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, id, 1)

      const runId = RunId.make('manual-running')
      const inputId = InputId.make('manual-input')
      const request = InputId.make('manual-request')
      const replacement = { ...appointment(cwd, 'replacement'), replaces: id }

      yield* store.appendBatch(id, [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Plan further.',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', runId, inputId },
      ])

      expect(yield* actions.work(id)).toContainEqual({ _tag: 'Run', runId, state: 'Running' })

      expect(yield* actions.appoint(replacement).pipe(Effect.flip)).toMatchObject({
        reason: 'CaptainHasWork',
      })

      expect(yield* actions.end(id, { _tag: 'Run', runId })).toEqual([])

      yield* store.appendBatch(id, [
        {
          _tag: 'ThreadRequested',
          request,
          runId,
          toolCallId: ToolCallId.make('ask'),
          target,
          text: 'Status?',
          notify: true,
        },
        { _tag: 'ThreadRequestClosed', request, status: 'completed', answer: 'Ready.' },
      ])

      using db = new Database(database)

      db.run(
        'INSERT INTO background_waits (thread_id, id, run_id, name, watch) VALUES (?, ?, ?, ?, ?)',
        [
          id,
          1,
          runId,
          'Wait for pull request',
          JSON.stringify({
            target: {
              kind: 'pullRequest',
              owner: 'team',
              name: 'product',
              number: 1,
              until: 'merged',
            },
            startedAt: 0,
            deadline: 100,
          }),
        ],
      )

      expect(yield* actions.work(id)).toEqual([
        { _tag: 'Request', request, target, title: 'Untitled thread', state: 'Answered' },
        { _tag: 'Watch', id: 1, name: 'Wait for pull request', state: 'Open' },
      ])

      expect(yield* actions.appoint(replacement).pipe(Effect.flip)).toMatchObject({
        reason: 'CaptainHasWork',
      })

      expect(yield* actions.end(id, { _tag: 'Watch', id: 1, state: 'Ended' })).toHaveLength(2)
      expect(yield* actions.end(id, { _tag: 'Watch', id: 1, state: 'Open' })).toHaveLength(1)
      expect(yield* actions.end(id, { _tag: 'Request', request, state: 'Open' })).toHaveLength(1)

      expect(yield* actions.appoint(replacement).pipe(Effect.flip)).toMatchObject({
        reason: 'CaptainHasWork',
      })

      expect(yield* actions.end(id, { _tag: 'Request', request, state: 'Answered' })).toEqual([])

      expect(yield* attemptOutcomes(database, id, cwd)).toEqual([])

      expect(
        tagged(yield* store.read(id), 'InputQueued').some(
          (event) => event.inputId === notificationId(request),
        ),
      ).toBe(false)

      yield* actions.appoint(replacement)
    }),
  ))

const begin = (store: Effect.Success<typeof server>['store'], id: ThreadId, runId: RunId) => {
  const inputId = InputId.make('user-' + runId)

  return store.appendBatch(id, [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'Ask the team.',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId, runId },
  ])
}

test('applies the saved appointment to the Git checkout rule and counts a user-started run', () =>
  run(
    Effect.gen(function* () {
      const {
        cwd,
        id: target,
        actions,
        store,
        execution,
        coordination,
        catalog,
        database,
      } = yield* server

      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, id, 1)

      yield* git(cwd, ['init', '--quiet'])

      const runId = RunId.make('user-run')

      yield* begin(store, id, runId)

      const identity = (ordinal: number) => ({
        threadId: id,
        runId,
        toolCallId: ToolCallId.make(`call-${ordinal}`),
      })

      expect(
        yield* coordination
          .execute(identity(-1), 'start_thread', {
            title: 'Client',
            task: 'Check this repo.',
            checkout: 'current',
          })
          .pipe(Effect.flip),
      ).toMatchObject({ message: expect.stringContaining('No thread was started.') })

      for (let i = 0; i < 31; i++) {
        const call = identity(i)
        const request = requestId(call)

        yield* store.appendBatch(id, [
          {
            _tag: 'ThreadRequested',
            runId,
            toolCallId: call.toolCallId,
            request,
            target,
            notify: false,
            text: 'Status?',
          },
          { _tag: 'ThreadRequestClosed', request, status: 'completed' },
        ])
      }

      const send = (ordinal: number) =>
        coordination.execute(identity(ordinal), 'message_thread', {
          thread: target,
          text: 'Status?',
          notify: false,
        })

      const receipt = yield* send(31)

      expect(yield* send(31)).toBe(receipt)

      expect(yield* send(32).pipe(Effect.flip)).toMatchObject({
        message: expect.stringContaining('already sent 32'),
      })

      using db = new Database(database)

      db.run("UPDATE threads SET captain = 'Former' WHERE id = ?", [id])

      expect(Option.getOrThrow(yield* catalog.find(id)).captain).toBe('Former')

      expect(yield* send(31).pipe(Effect.flip)).toMatchObject({
        message: expect.stringContaining('Only the appointed captain'),
      })
    }),
  ))

test('a captain can start work outside Git but cannot start in an unreadable repository', () =>
  run(
    Effect.gen(function* () {
      const { cwd, fs, actions, store, execution, coordination } = yield* server
      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, id, 1)

      const runId = RunId.make('checkout-probe')

      yield* begin(store, id, runId)

      const start = (name: string) =>
        coordination.execute(
          { threadId: id, runId, toolCallId: ToolCallId.make(name) },
          'start_thread',
          { title: 'Review', task: 'Check the project.', checkout: 'current' },
        )

      yield* start('outside')

      yield* fs.makeDirectory(cwd + '/objects')

      yield* fs.makeDirectory(cwd + '/refs')

      const trace = process.env['GIT_TRACE']

      process.env['GIT_TRACE'] = '1'

      yield* start('traced').pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (trace === undefined) {
              delete process.env['GIT_TRACE']
            } else {
              process.env['GIT_TRACE'] = trace
            }
          }),
        ),
      )

      yield* fs.remove(cwd + '/objects', { recursive: true })

      yield* fs.remove(cwd + '/refs', { recursive: true })

      yield* fs.makeDirectory(cwd + '/.git')

      expect(yield* start('corrupt').pipe(Effect.flip)).toMatchObject({
        message: expect.stringContaining('could not verify'),
      })

      yield* fs.remove(cwd + '/.git')

      yield* git(cwd, ['init', '--bare', '--quiet'])

      yield* fs.remove(cwd + '/HEAD')

      expect(yield* start('corrupt-bare').pipe(Effect.flip)).toMatchObject({
        message: expect.stringContaining('could not verify'),
      })

      expect(tagged(yield* store.read(id), 'ThreadRequested')).toHaveLength(2)
    }),
  ))

test('the server refuses a captain check watch before even checking shell syntax', () =>
  run(
    Effect.gen(function* () {
      const { cwd, actions, database, id: ordinary } = yield* server
      const threadId = yield* actions.appoint(appointment(cwd))
      let checks = 0

      const watches = yield* makeThreadWatches(
        database,
        () =>
          Effect.sync(() => {
            checks++

            return { exitCode: 0, output: '' }
          }),
        { settled: () => {}, changed: () => {}, verify: () => Effect.void },
      )

      const request = {
        action: 'start',
        kind: 'check',
        command: 'true',
        name: 'Check',
        timeout: 60,
      } as const

      const context = {
        runId: RunId.make('watch-run'),
        toolCallId: ToolCallId.make('watch'),
        workingDirectory: cwd,
      }

      expect(
        yield* watches.service.start(request, { ...context, threadId }).pipe(Effect.flip),
      ).toMatchObject({
        message: 'A captain cannot start a check watch.',
      })

      expect(checks).toBe(0)

      yield* watches.service.start(request, { ...context, threadId: ordinary })

      expect(checks).toBeGreaterThan(0)
    }),
  ))

const requested = Effect.gen(function* () {
  const fixture = yield* server
  const { cwd, id: target, actions, store, execution, coordination } = fixture
  const id = yield* actions.appoint(appointment(cwd))

  yield* runsEnded({ store, execution }, id, 1)

  yield* begin(store, target, RunId.make('recipient-busy'))

  const runId = RunId.make('captain-sending')
  const identity = { threadId: id, runId, toolCallId: ToolCallId.make('dispatch') }

  yield* begin(store, id, runId)

  yield* coordination.execute(identity, 'message_thread', { thread: target, text: 'Review this.' })

  yield* store.append(id, { _tag: 'RunEnded', runId })

  return { ...fixture, id, target, request: requestId(identity) }
})

test('an open request blocks replacement until EndCaptainWork cancels it without a wake', () =>
  run(
    Effect.gen(function* () {
      const { cwd, id, target, actions, store, request } = yield* requested

      expect(yield* actions.work(id)).toEqual([
        { _tag: 'Request', state: 'Open', request, target, title: 'Ask the team.' },
      ])

      const next = { ...appointment(cwd, 'next'), replaces: id }

      expect(yield* actions.appoint(next).pipe(Effect.flip)).toMatchObject({
        reason: 'CaptainHasWork',
      })

      expect(yield* actions.end(id, { _tag: 'Request', request, state: 'Open' })).toEqual([])

      const history = yield* store.read(id)

      expect(tagged(history, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled' },
      ])

      expect(
        tagged(history, 'InputAccepted').some(({ inputId }) => inputId === notificationId(request)),
      ).toBe(false)

      yield* actions.appoint(next)
    }),
  ))

test('ending a request to a recipient with undecodable events makes it unavailable', () =>
  run(
    Effect.gen(function* () {
      const { cwd, database, id, target, actions, store, request } = yield* requested

      using db = new Database(database)

      db.run(
        `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
        SELECT thread_id, MAX(sequence) + 1, '{"_tag":"EventOfANewerBuild"}', 1
        FROM thread_events WHERE thread_id = ?`,
        [target],
      )

      expect(yield* actions.end(id, { _tag: 'Request', request, state: 'Open' })).toEqual([])

      expect(tagged(yield* store.read(id), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'unavailable', reason: 'Unavailable' },
      ])

      expect(yield* actions.appoint({ ...appointment(cwd, 'next'), replaces: id })).not.toBe(id)
    }),
  ))

test('only the user can archive or complete the appointed captain', () =>
  run(
    Effect.gen(function* () {
      const {
        actions,
        authority,
        cwd,
        store,
        execution,
        coordination,
        catalog,
        database,
        id: peer,
      } = yield* server

      const captain = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, captain, 1)

      const runId = RunId.make('peer-run')
      const sequence = (yield* store.read(captain)).at(-1)?.sequence ?? 0

      yield* begin(store, peer, runId)

      yield* catalog.markRead(captain, sequence)

      expect(
        yield* catalog.archives.archive(captain, 10, null, { source: peer }).pipe(Effect.flip),
      ).toMatchObject({ reason: 'Unauthorized' })

      const identity = { threadId: peer, runId, toolCallId: ToolCallId.make('organize') }

      expect(
        yield* coordination
          .execute(identity, 'organize_thread', {
            thread: captain,
            action: 'archive',
          })
          .pipe(Effect.flip),
      ).toMatchObject({ message: 'Only the user can archive the appointed captain.' })

      expect(
        yield* coordination
          .execute(identity, 'organize_thread', {
            thread: captain,
            action: 'complete',
            sequence,
            revision: null,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ message: 'Only the user can complete the appointed captain.' })

      expect(
        yield* makeThreadLifecycle(database, authority).change({
          id: captain,
          sequence,
          revision: null,
          change: { _tag: 'Complete' },
        }),
      ).toMatchObject({ state: 'Completed' })
    }),
  ))

const queueWatch = Effect.fnUntraced(function* (
  database: string,
  store: Effect.Success<typeof server>['store'],
  id: ThreadId,
) {
  using db = new Database(database)

  db.run(
    'INSERT INTO background_waits (thread_id, id, run_id, name, ready, watch) VALUES (?, 1, ?, ?, 1, ?)',
    [
      id,
      'watch-run',
      'Release PR',
      JSON.stringify({
        target: { kind: 'pullRequest', owner: 'team', name: 'product', number: 1, until: 'merged' },
        startedAt: 0,
        deadline: 100,
        outcome: { result: 'met', output: '', finishedAt: 10 },
      }),
    ],
  )

  const inputId = InputId.make('watch-result')

  yield* store.append(id, {
    _tag: 'InputQueued',
    inputId,
    text: '',
    delivery: 'FollowUp',
    continuation: true,
    attachments: [],
    mentions: [],
    background: [
      { id: 1, name: 'Release PR', status: 'completed', watch: { result: 'met', output: '' } },
    ],
  })

  return inputId
})

test('discarding an ended watch withdraws its queued follow-up', () =>
  run(
    Effect.gen(function* () {
      const { actions, cwd, database, store, execution } = yield* server
      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, id, 1)

      const inputId = yield* queueWatch(database, store, id)

      expect(yield* actions.end(id, { _tag: 'Watch', id: 1, state: 'Ended' })).toEqual([])
      expect(tagged(yield* store.read(id), 'InputWithdrawn')).toMatchObject([{ inputId }])

      expect(
        yield* execution.submit({ id, inputId, text: '', continuation: true }).pipe(Effect.flip),
      ).toMatchObject({ reason: 'InvalidInput' })
    }),
  ))

test('discard waits for the live captain that already read the watch follow-up', () =>
  run(
    Effect.gen(function* () {
      const {
        actions,
        authority,
        cwd,
        database,
        directory,
        store,
        execution: first,
        catalog,
        provider,
      } = yield* server

      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution: first }, id, 1)

      const inputId = yield* queueWatch(database, store, id)
      const read = yield* Deferred.make<void>()
      const accept = yield* Deferred.make<void>()
      const ending = yield* Deferred.make<'Gated' | 'Finished'>()

      const loop = AgentLoop.make().pipe(
        Effect.provide(ToolRegistry.layer([])),
        Effect.provideService(StandingOrders, {
          forRun: () =>
            Deferred.succeed(read, undefined).pipe(
              Effect.andThen(Deferred.await(accept)),
              Effect.as(undefined),
            ),
        }),
      )

      const execution = Context.get(
        yield* Layer.build(
          threadExecutionLayer(
            database,
            authority,
            () => provider.layer,
            undefined,
            directory,
            undefined,
            loop,
          ),
        ),
        ThreadExecution,
      )

      const guarded = captainActions(
        catalog,
        {
          ...execution,
          withInputGate: (thread, operation) =>
            Deferred.succeed(ending, 'Gated').pipe(
              Effect.andThen(execution.withInputGate(thread, operation)),
            ),
        },
        () => Effect.die('Unexpected placement'),
      )

      const submit = yield* execution
        .submit({ id, inputId, text: '', continuation: true })
        .pipe(Effect.forkChild)

      yield* Deferred.await(read)

      const discard = yield* guarded.end(id, { _tag: 'Watch', id: 1, state: 'Ended' }).pipe(
        Effect.tap(() => Deferred.succeed(ending, 'Finished')),
        Effect.forkChild,
      )

      const order = yield* Deferred.await(ending)

      yield* Deferred.succeed(accept, undefined)

      expect(order).toBe('Gated')
      expect(yield* Fiber.join(submit)).toBe(inputId)

      expect(yield* Fiber.join(discard)).not.toContainEqual(
        expect.objectContaining({ _tag: 'Watch' }),
      )

      const events = yield* runsEnded({ store, execution }, id, 2)

      expect(tagged(events, 'InputAccepted').map((event) => event.inputId)).toEqual([
        InputId.make('captain'),
        inputId,
      ])

      expect(tagged(events, 'InputWithdrawn')).toEqual([])
    }),
  ))

test('cancelling an open room watch leaves its newly ended result for the user', () =>
  run(
    Effect.gen(function* () {
      const { cwd, database, actions, execution, store, catalog } = yield* server
      const id = yield* actions.appoint(appointment(cwd))

      yield* runsEnded({ store, execution }, id, 1)

      using db = new Database(database)

      const watch = {
        target: { kind: 'room', room: 'release', pattern: 'ready' },
        startedAt: 0,
        deadline: 100,
      }

      db.run(
        'INSERT INTO background_waits (thread_id, id, run_id, name, watch) VALUES (?, 1, ?, ?, ?)',
        [id, 'watch-run', 'Release room', JSON.stringify(watch)],
      )

      const guarded = captainActions(
        catalog,
        {
          ...execution,
          withInputGate: (_thread, operation) =>
            Effect.sync(() => {
              db.run('UPDATE background_waits SET watch = ? WHERE thread_id = ? AND id = 1', [
                JSON.stringify({
                  ...watch,
                  outcome: { result: 'met', output: 'Ready', finishedAt: 10 },
                }),
                id,
              ])
            }).pipe(Effect.andThen(operation)),
        },
        () => Effect.die('Unexpected placement'),
      )

      expect(yield* guarded.end(id, { _tag: 'Watch', id: 1, state: 'Open' })).toEqual([
        { _tag: 'Watch', id: 1, name: 'Release room', state: 'Ended' },
      ])

      expect(yield* actions.end(id, { _tag: 'Watch', id: 1, state: 'Ended' })).toEqual([])
    }),
  ))
