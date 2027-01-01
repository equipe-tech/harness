import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost } from '@harness/agent-loop/room-posts'
import { roomBudget } from '@harness/agent-loop/room-wakes'
import { InputId, RunId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Deferred, Effect } from 'effect'

import { makeBackgroundCompletions } from './background-completions.ts'
import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { startedInput } from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { makeThreadWatches } from './thread-watches.ts'

const spent = Effect.fnUntraced(function* (cause: string) {
  const fixture = yield* dispatched
  const { sql, store, source, target, receipt, accepted, room, identity } = fixture

  yield* store.appendBatch(target, [receipt, accepted])

  for (const [threadId, runId, id] of [
    [target, reviewer, 41],
    [source, identity.runId, 42],
  ] as const) {
    yield* savedWatches(sql).save({
      threadId,
      runId,
      id,
      name: 'Room: Build',
      watch: { startedAt: 0, deadline: 60_000, target: { kind: 'room', room, until: 'post' } },
    })

    yield* store.append(threadId, { _tag: 'RunEnded', runId, waits: [{ id, runId }] })
  }

  if (cause === 'takeover') {
    const runId = RunId.make('private')

    yield* store.appendBatch(target, [
      ...startedInput(InputId.make('private'), runId),
      ended(runId),
    ])
  }

  const first = yield* savePost(sql, {
    threadId: source,
    runId: identity.runId,
    post: RoomPostId.make('first'),
    text: 'Start',
  })

  expect(first.met).toEqual([target])

  yield* sql`
    WITH RECURSIVE previous(id) AS (
      SELECT 1 UNION ALL SELECT id + 1 FROM previous WHERE id < 31
    )
    INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
    SELECT ${target}, id, ${room}, ${source}, id, 0 FROM previous
  `

  const held = yield* savePost(sql, {
    threadId: target,
    runId: reviewer,
    post: RoomPostId.make('second'),
    text: 'Follow up',
  })

  expect(held).toMatchObject({ met: [], paused: true })

  if (cause === 'revocation') {
    yield* sql`UPDATE board_invitations SET retired = 1`
  }

  return fixture
})

test.each(['revocation', 'takeover'])(
  'an invitation wake lost to %s refunds the Room before rechecking the next listener',
  (cause) =>
    timed(
      Effect.gen(function* () {
        const { source, target, database, store, sql, room } = yield* spent(cause)
        const published = yield* Deferred.make<void>()
        const rechecked = yield* Deferred.make<void>()
        const refunds: Array<unknown> = []

        using db = new Database(database, { readonly: true })

        const watches = yield* makeThreadWatches(database, () => Effect.never, {
          changed: () => undefined,
          settled: () => undefined,
          verify: () => Effect.void,
        })

        yield* watches.rooms.subscribe(() => Deferred.doneUnsafe(rechecked, Effect.void))

        yield* makeBackgroundCompletions(database, (yield* CommandSessions).background, {
          teamPlanning: true,
          stored: (thread) => storedThread(database, thread),
          authority: yield* makeThreadAuthority,
          owned: (thread) => thread === source,
          withdraw: () => Effect.void,
          submit: () => Effect.die('A discarded wake must not resume the peer'),
          roomReleased: (id) => {
            refunds.push(db.query('SELECT COUNT(*) AS used FROM room_wakes WHERE room = ?').get(id))

            watches.rooms.released(id)
          },
          changes: {
            ...makeThreadChanges(),
            publish: () => Deferred.doneUnsafe(published, Effect.void),
          },
        })

        yield* Deferred.await(published)

        expect(yield* store.backgroundWaits(target)).toEqual([])
        expect(refunds).toEqual([{ used: 31 }])

        yield* Deferred.await(rechecked)

        expect(yield* store.backgroundWaits(source)).toMatchObject([
          { id: 42, watch: { outcome: { result: 'met' } } },
        ])

        expect((yield* roomBudget(sql, room)).used).toBe(32)
      }).pipe(Effect.provide(CommandSessions.layerWithEnvironment({ SHELL: '/unsupported' }))),
    ),
)
