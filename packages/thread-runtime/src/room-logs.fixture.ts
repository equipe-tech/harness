import type { Database } from 'bun:sqlite'

import type { ThreadId } from '@harness/contracts/ids'

export const seedRoom = (
  db: Database,
  project: string,
  threads: ReadonlyArray<ThreadId>,
  posts: number,
  group = { id: 'api', name: 'API' },
) => {
  for (const id of threads) {
    db.run('UPDATE threads SET thread_group = ? WHERE id = ?', [JSON.stringify(group), id])
  }

  const room = 'room-' + group.id

  db.run('INSERT INTO rooms (id, project, group_id, created_at) VALUES (?, ?, ?, 1)', [
    room,
    project,
    group.id,
  ])

  const post = (sequence: number) =>
    db.run(
      `INSERT INTO room_posts (room, sequence, id, text, mentions, posted_at)
       VALUES (?, ?, ?, 'News', '[]', 1)`,
      [room, sequence, room + '-' + sequence],
    )

  for (let sequence = 1; sequence <= posts; sequence++) {
    post(sequence)
  }

  return post
}
