import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { roomPage, savePost } from '@harness/agent-loop/room-posts'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'

test('upgrading a room log preserves unread posts and a ready check watch', () =>
  timed(
    Effect.gen(function* () {
      const { database, room, sql, store, source, target } = yield* deliveryRoom
      const runId = RunId.make('check-run')
      const post = RoomPostId.make('original-post')

      yield* savePost(sql, { threadId: source, runId, post, text: 'Original post' })

      yield* savedWatches(sql).save({
        threadId: target,
        id: 17,
        runId,
        name: 'Tests',
        watch: {
          startedAt: 0,
          deadline: 12_000,
          target: { kind: 'check', command: 'true', interval: 10 },
        },
      })

      yield* store.append(target, { _tag: 'RunEnded', runId })

      using old = new Database(database)

      old.exec(`
        DROP TRIGGER room_budget_closed;
        DROP TRIGGER room_budget_input;
        DROP TRIGGER room_budget_post;
        DROP TRIGGER room_pair_check;
        DROP TRIGGER room_pair_read;
        DROP TRIGGER room_watch_closed;
        DROP TRIGGER room_watch_left;
        DROP TRIGGER room_watch_renamed;
        DROP TRIGGER room_watch_forgotten;
        DROP TRIGGER room_wake_cancelled;
        DROP TRIGGER room_wake_read;
        DROP INDEX room_watch_target;
        DROP INDEX room_posts_user;
        DROP INDEX room_deliveries_input;
        DROP TABLE room_budgets;
        DROP TABLE room_wakes;
        DROP TABLE room_blocked;
      `)

      expect(old.query("SELECT name FROM sqlite_schema WHERE name = 'room_wakes'").all()).toEqual(
        [],
      )

      yield* ThreadCatalog.pipe(Effect.provide(threadCatalogLayer(database)))

      const reopened = yield* ThreadStore.pipe(Effect.provide(ThreadStore.sqlite(database)))

      const check = {
        id: 17,
        runId,
        name: 'Tests',
        inputId: null,
        ready: true,
        watch: {
          startedAt: 0,
          deadline: 12_000,
          target: { kind: 'check', command: 'true', interval: 10 },
        },
      } as const

      expect(yield* roomPage(sql, { room, total: 1 }, { limit: 1 })).toEqual({
        room,
        total: 1,
        hasOlder: false,
        posts: [
          {
            id: post,
            sequence: 1,
            at: 0,
            author: { _tag: 'Thread', thread: source },
            text: 'Original post',
            mentions: [],
          },
        ],
      })

      expect(yield* reopened.unreadRoomPosts(target)).toEqual({
        room,
        through: 1,
        unread: 1,
        posts: [{ sequence: 1, author: source, postedAt: 0, text: 'Original post' }],
      })

      expect(yield* reopened.backgroundWaits(target)).toEqual([check])

      const watches = savedWatches(sql)

      yield* watches.save({
        threadId: target,
        id: 18,
        runId,
        name: 'Room: Build',
        watch: { startedAt: 0, deadline: 12_000, target: { kind: 'room', room, until: 'post' } },
      })

      yield* sql`INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
        VALUES (${target}, 18, ${room}, ${source}, 1, 0), (${target}, 16, ${room}, ${source}, 1, 0)`

      expect(yield* watches.cancel(target, 18)).toEqual({ room, inputId: null })
      expect(yield* reopened.backgroundWaits(target)).toEqual([check])
      expect(yield* sql`SELECT id FROM room_wakes`.values).toEqual([[16]])
    }),
  ))
