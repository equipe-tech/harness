import type { Rooms } from './rooms.ts'
import type { TeamStop } from './team-stop.ts'

export const roomHandlers = (rooms: Rooms['Service'], team: TeamStop['Service']) => ({
  ReadRoomPosts: rooms.read,
  PostToRoom: rooms.post,
  ChangeRoom: rooms.change,
  ReadFinishedTasks: rooms.finishedTasks,
  ReadTeamAudience: rooms.audience,
  StopTeam: team.stop,
})

export const roomWatches = (rooms: Rooms['Service']) => ({
  WatchRoom: rooms.watch,
  WatchBoard: rooms.watchBoard,
})
