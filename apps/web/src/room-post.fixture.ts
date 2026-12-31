import { RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'

export const post = (sequence: number): RoomPost => ({
  id: RoomPostId.make(String(sequence)),
  sequence,
  at: sequence,
  author: { _tag: 'User' },
  text: 'Ready',
  mentions: [],
})
