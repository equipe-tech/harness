import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { coordinationScope } from '@harness/agent-loop/run-authority'
import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { parkedRun, savedRun } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { dispatched } from './board-dispatch.fixture.ts'
import { noCancellation, workerRun } from './delegated-tasks.fixture.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { timed } from './room-delivery.fixture.ts'
import {
  pollUntil,
  reply,
  run,
  startedInput,
  tagged,
  waitingSleeps,
} from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { scripted } from './thread-requests.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

const worker = ThreadId.make('review-worker')
const task = 'Check the build.'
const acceptedTask = startedInput(InputId.make('task:review'), workerRun, task)

const park = Effect.fnUntraced(function* (isolated = false) {
  const room = yield* dispatched
  const { store, database, target, receipt, accepted, source, identity } = room
  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

  yield* store.append(source, ended(identity.runId))

  yield* store.appendBatch(target, [
    receipt,
    { ...accepted, runId: savedRun },
    ...parkedRun({}, { review: task })
      .slice(2)
      .map((event) =>
        isolated && event._tag === 'TaskDelegated'
          ? { ...event, isolation: { base: 'base' } }
          : event,
      ),
  ])

  return { ...room, catalog }
})

const parked = park()

const following = Effect.fnUntraced(function* (planning: boolean) {
  const room = yield* parked
  const { catalog, store, target, database, directory } = room

  yield* catalog.prepareWorker(worker, target)

  yield* store.appendBatch(worker, [...acceptedTask, ended(workerRun)])

  const authority = yield* makeThreadAuthority
  const manager = yield* makeThreadRequests(database, authority, undefined, planning)
  const provider = scripted(reply('Done.'))

  const layer = threadExecutionLayer(
    database,
    authority,
    () => provider.layer,
    undefined,
    directory,
    undefined,
    undefined,
    undefined,
    undefined,
    manager.service,
  )

  const start = Effect.gen(function* () {
    const execution = Context.get(
      yield* Layer.build(layer.pipe(Layer.provide(BunServices.layer))),
      ThreadExecution,
    )

    const released = pollUntil(
      Effect.sync(() => execution.agentBusy(target)),
      (busy) => !busy,
    )

    yield* Stream.runHead(execution.follow({ id: target, after: 0, resume: true }))

    yield* released

    return { execution, released }
  })

  return { ...room, provider, start }
})

test.each(['planning', 'collaboration', 'run', 'input'])(
  'follow cannot resume an invitation for a worker reply without matching %s access, but a private message takes over',
  (missing) =>
    run(
      Effect.gen(function* () {
        const { allow, sql, store, target, provider, start } = yield* following(
          missing !== 'planning',
        )

        if (missing === 'collaboration') {
          yield* allow(false)
        }

        if (missing === 'run') {
          yield* sql`UPDATE board_runs SET run_id = 'other' WHERE thread_id = ${target}`
        }

        if (missing === 'input') {
          yield* sql`UPDATE board_runs SET input_id = 'other' WHERE thread_id = ${target}`
        }

        const { execution, released } = yield* start

        expect(provider.requests).toHaveLength(0)
        expect(tagged(yield* store.read(target), 'TaskFinished')).toEqual([])

        yield* execution.submit({
          id: target,
          inputId: InputId.make('mine'),
          text: 'Check my changes.',
        })

        yield* released

        const events = yield* store.read(target)

        expect(provider.requests.map(({ runId }) => runId)).toEqual([savedRun])

        expect(tagged(events, 'InputAccepted').at(-1)).toMatchObject({
          inputId: 'mine',
          runId: savedRun,
        })

        expect(coordinationScope(events, savedRun)).toBe('Notices')
      }),
    ),
)

const watch = Effect.fnUntraced(function* (
  { database, catalog, project }: Effect.Success<typeof parked>,
  planning: boolean,
  afterPlacement: Effect.Effect<void> = Effect.void,
) {
  const started: Array<string> = []

  const placement = Layer.succeed(ThreadCatalog, {
    ...catalog,
    prepareWorker: (...args) =>
      catalog.prepareWorker(...args).pipe(Effect.tap(() => afterPlacement)),
  })

  const tasks = yield* makeDelegatedTasks(
    database,
    placement,
    {
      ...noCancellation,
      checkouts: {
        ...noCancellation.checkouts,
        place: () => Effect.succeed({ cwd: project, systemPrompt: '', project }),
        begin: () =>
          Effect.sync(() => {
            started.push('setup')

            return true
          }),
      },
      isRunning: () => false,
      resume: (id) =>
        Effect.sync(() => {
          started.push('resume ' + id)
        }),
      submit: ({ id, inputId }) =>
        Effect.sync(() => {
          started.push('submit ' + id)

          return inputId
        }),
    },
    undefined,
    planning,
  )

  yield* Effect.forkScoped(tasks.watch)

  yield* waitingSleeps((count) => count > 0)

  return started
})

test('restart with team planning off neither places nor starts an invited worker', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* parked
      const started = yield* watch(room, false)

      expect({ placed: Option.isSome(yield* room.catalog.read(worker)), started }).toEqual({
        placed: false,
        started: [],
      })
    }),
  ))

test('revocation during placement prevents an invited worker from starting isolated setup', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* park(true)

      expect(yield* watch(room, true, room.allow(false))).toEqual([])
      expect(Option.isSome(yield* room.catalog.read(worker))).toBe(true)
    }),
  ))

test('a pending private interrupt resumes the peer without delivering the invited task', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* parked
      const [queued] = startedInput(InputId.make('mine'), savedRun)

      yield* room.store.append(room.target, queued)

      expect(yield* watch(room, false)).toEqual(['resume ' + room.target])
      expect(Option.isSome(yield* room.catalog.read(worker))).toBe(false)
    }),
  ))

test('only the worker call after private takeover can start without invitation access', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* parked

      yield* room.store.appendBatch(room.target, [
        ...startedInput(InputId.make('mine'), savedRun),
        {
          _tag: 'TaskDelegated',
          runId: savedRun,
          worker: ThreadId.make('private-worker'),
          toolCallId: ToolCallId.make('private'),
          task: 'Check my changes.',
        },
      ])

      expect(yield* watch(room, false)).toEqual(['submit private-worker'])
      expect(Option.isSome(yield* room.catalog.read(worker))).toBe(false)
    }),
  ))

test.each(['submit', 'resume'])(
  'revocation during placement prevents worker %s while the invited call stays pending',
  (delivery) =>
    timed(
      Effect.gen(function* () {
        const room = yield* parked
        const { catalog, target, store, allow } = room

        if (delivery === 'resume') {
          yield* catalog.prepareWorker(worker, target)

          yield* store.appendBatch(worker, acceptedTask)
        }

        const started = yield* watch(room, true, allow(false))

        expect(Option.isSome(yield* catalog.read(worker))).toBe(true)
        expect(started).toEqual([])
      }),
    ),
)

test('a pending invited worker waits for collaboration before placement and delivery', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* parked

      yield* room.allow(false)

      const started = yield* watch(room, true)

      expect(Option.isSome(yield* room.catalog.read(worker))).toBe(false)
      expect(started).toEqual([])

      yield* room.allow(true)

      yield* TestClock.adjust('1 second')

      yield* waitingSleeps((count) => count > 0)

      expect(started).toEqual(['submit review-worker'])
    }),
  ))
