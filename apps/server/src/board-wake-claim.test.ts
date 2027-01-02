import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ToolCallId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer } from 'effect'

import { scriptedProvider, stop } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reviewer } from './board-dispatch.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { boardPlanning } from './board-planning.ts'
import { charged, inputId, parkReady } from './board-wake-dispatch.fixture.ts'
import { Rooms } from './rooms.ts'
import { pollUntil, run } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { userStops } from './thread-requests.events.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

const claimedWait = Effect.fnUntraced(function* (scope: 'Full' | 'Notices') {
  const room = yield* charged
  const { target, plan, asSource, asTarget, board, objective, sql } = room
  const asActor = scope === 'Full' ? asSource : asTarget

  const wait =
    scope === 'Full'
      ? plan('control')
      : { threadId: target, runId: reviewer, toolCallId: ToolCallId.make('control') }

  const { threadId, runId } = wait

  const claim = yield* asActor(
    board.mutate(
      { threadId, runId, toolCallId: ToolCallId.make('claim') },
      { objective, revision: 3, action: { _tag: 'Claim' } },
    ),
  )

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  yield* asActor(parkReady(room, wait))

  yield* asSource(
    board.mutate(plan('create-next'), {
      objective,
      revision: 4,
      action: { _tag: 'Create', title: 'Second', expected: 'Tests', needs: [] },
    }),
  )

  expect(yield* asActor(board.resumeBoard(wait))).toBe(true)

  const state = sql`
    SELECT json_extract(t.body,'$.state._tag'),o.revision,b.revision
    FROM board_tasks t JOIN board_objectives o ON o.id=t.objective JOIN team_boards b ON b.room=o.room
    WHERE t.id=${task} AND json_extract(t.body,'$.state.attempt')=${attempt}
      AND json_extract(t.body,'$.state.member')=${threadId} AND json_extract(t.body,'$.state.run')=${runId}
  `.values

  expect(yield* state).toEqual([['Claimed', 5, 4]])

  return { ...room, state, task, attempt, threadId, runId }
})

const preparing = Effect.fnUntraced(function* (scope: 'Full' | 'Notices') {
  const room = yield* claimedWait(scope)
  const { threadId, store, database, directory, state, task, attempt, runId, sql } = room
  const authority = yield* makeThreadAuthority
  const { service, board } = yield* makeThreadRequests(database, authority, undefined, true)
  const rooms = yield* Rooms.pipe(Effect.provide(Rooms.readOnly))
  const reached = yield* Deferred.make<void>()
  const proceed = yield* Deferred.make<void>()

  const gate = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(proceed)))

  const provider = scriptedProvider([
    turn('work_board', 'finish', {
      revision: 5,
      action: { _tag: 'Complete', task, attempt, result: 'Reviewed', evidence: 'Tests passed' },
    }),
    stop,
  ])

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
    {
      ...service,
      execute: boardPlanning(board, rooms).execute,
      allowed: (thread, id) => service.allowed(thread, id).pipe(Effect.tap(() => gate)),
    },
  )

  const execution = Context.get(
    yield* Layer.build(layer.pipe(Layer.provide(BunServices.layer))),
    ThreadExecution,
  )

  yield* execution.submit({ id: threadId, inputId, text: '', continuation: true })

  yield* Deferred.await(reached)

  yield* Effect.addFinalizer(() => Deferred.succeed(proceed, undefined))

  const finish = Deferred.succeed(proceed, undefined).pipe(
    Effect.andThen(pollUntil(store.read(threadId), () => !execution.agentBusy(threadId))),
  )

  expect((yield* store.read(threadId)).at(-1)).toMatchObject({
    _tag: 'InputAccepted',
    inputId,
    runId,
  })

  expect(provider.requests).toEqual([])

  expect(
    yield* sql`SELECT state,settled FROM board_waits WHERE thread_id=${threadId} AND run_id=${runId}
      AND tool_call_id='control'`.values,
  ).toEqual([['Consumed', 1]])

  expect(yield* state).toEqual([['Claimed', 5, 4]])

  return { ...room, provider, finish }
})

test.each(['Full', 'Notices'] as const)(
  'Continue on an unread paid Board wake keeps the claim and lets the same %s run complete it',
  (scope) =>
    run(
      Effect.gen(function* () {
        const { state, sql, provider, runId, finish } = yield* preparing(scope)
        const events = yield* finish

        expect(provider.requestAt(0).runId).toBe(runId)
        expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
        expect(yield* state).toEqual([['Completed', 6, 5]])

        expect(yield* sql`SELECT count(*) FROM room_wakes WHERE id<0`.values).toEqual([[2]])
      }),
    ),
)

test('denying a paid Continue after acceptance still suspends the invited claim', () =>
  run(
    Effect.gen(function* () {
      const { source, store, identity, provider, runId, state, finish } =
        yield* preparing('Notices')

      yield* store.append(source, userStops(identity.runId))

      const events = yield* finish

      expect(provider.requests).toEqual([])
      expect(events.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId })
      expect(yield* state).toEqual([['Suspended', 6, 5]])
    }),
  ))
