import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import type { ThreadStore } from './thread-store.ts'

export const readRoomPosts = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  thread: ThreadId,
  runId: RunId,
) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pending = yield* store.unreadRoomPosts(thread)

    if (!pending) {
      return []
    }

    const { room, through, unread, posts } = pending

    const saved = yield* store.appendBatch(
      thread,
      [{ _tag: 'RoomPostsRead', runId, room, through, older: unread - posts.length, posts }],
      undefined,
      { room: { thread, room, through, unread } },
    )

    if (saved.length > 0) {
      return saved
    }
  }

  return []
})
