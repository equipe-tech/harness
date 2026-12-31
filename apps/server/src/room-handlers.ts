import type { Rooms } from './rooms.ts'

export const roomHandlers = (rooms: Rooms['Service']) => ({
  ReadRoomPosts: rooms.read,
  PostToRoom: rooms.post,
  ChangeRoom: rooms.change,
})

export const roomWatches = (rooms: Rooms['Service']) => ({ WatchRoom: rooms.watch })
