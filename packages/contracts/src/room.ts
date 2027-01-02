import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import {
  BoardChannel,
  BoardFrame,
  BoardTarget,
  FinishedTasks,
  ReadFinishedTasks,
  StoppedTeam,
  StopTeam,
  TeamAudience,
} from './board-view.ts'
import { ThreadGroup } from './coordination.ts'
import { RoomId, ThreadId } from './ids.ts'
import { SubmittedMention } from './mention.ts'
import { quotedText } from './quoted-text.ts'
import { TeamLimitPercent } from './team-limit.ts'
import { WorkspaceError } from './workspace-error.ts'

export const roomLimits = {
  characters: 2000,
  mentions: 8,
  postsPerRun: 32,
  page: 50,
  postsPerRead: 16,
}

export const roomTextLength = (text: string) => quotedText(text).length - 2

export const roomWaitName = (group: string) => `Room: ${group}`

export { RoomId }

export const RoomPostId = Schema.NonEmptyString.check(Schema.isMaxLength(200)).pipe(
  Schema.brand('RoomPostId'),
)

export type RoomPostId = typeof RoomPostId.Type

export const RoomDelivery = Schema.Struct({
  thread: ThreadId,
  state: Schema.Literals(['Sending', 'Sent', 'Question', 'Left', 'Failed']),
  reason: Schema.optionalKey(
    Schema.Literals(['Stopped', 'Withdrawn', 'Checkout', 'Settings', 'Unavailable']),
  ),
})

export type RoomDelivery = typeof RoomDelivery.Type

export const RoomPost = Schema.Struct({
  id: RoomPostId,
  sequence: Schema.Natural,
  at: Schema.Natural,
  author: Schema.TaggedUnion({ User: {}, Thread: { thread: ThreadId } }),
  text: Schema.String,
  mentions: Schema.Array(ThreadId),
  marks: Schema.optionalKey(Schema.Array(SubmittedMention)),
  deliveries: Schema.optionalKey(Schema.Array(RoomDelivery)),
})

export type RoomPost = typeof RoomPost.Type

export const RoomBudget = Schema.Struct({
  preset: Schema.Literals(['interactive', 'autonomous']),
  limit: Schema.Natural,
  used: Schema.Natural,
  deadline: Schema.optionalKey(Schema.Natural),
})

export type RoomBudget = typeof RoomBudget.Type

export const RoomSettings = Schema.Struct({
  collaboration: Schema.Boolean,
  budget: Schema.optionalKey(RoomBudget),
})

export type RoomSettings = typeof RoomSettings.Type

const target = { project: Schema.NonEmptyString, group: ThreadGroup.fields.id }

export const RoomSummary = Schema.Struct(target)

export type RoomSummary = typeof RoomSummary.Type

export const RoomChannel = Schema.Struct({ ...target, board: Schema.optionalKey(BoardChannel) })

export type RoomChannel = typeof RoomChannel.Type

export const RoomPage = Schema.Struct({
  room: RoomId,
  posts: Schema.Array(RoomPost),
  hasOlder: Schema.Boolean,
  total: Schema.Natural,
})

export type RoomPage = typeof RoomPage.Type

export const RoomFrame = Schema.TaggedUnion({
  Off: {},
  Opened: { settings: RoomSettings, ...RoomPage.fields },
  Posted: { posts: Schema.NonEmptyArray(RoomPost), total: Schema.Natural },
  Delivered: { post: RoomPostId, deliveries: Schema.Array(RoomDelivery) },
  Changed: { settings: RoomSettings },
})

export type RoomFrame = typeof RoomFrame.Type

export const RoomHours = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 168 }))

export const RoomAction = Schema.TaggedUnion({
  TurnOn: {},
  TurnOff: { room: RoomId, sequence: Schema.Natural },
  SetBudget: {
    room: RoomId,
    budget: Schema.Union([
      Schema.Struct({ preset: Schema.Literal('interactive') }),
      Schema.Struct({
        preset: Schema.Literal('autonomous'),
        hours: RoomHours,
      }),
    ]),
  },
  SetLimit: { room: RoomId, percent: Schema.NullOr(TeamLimitPercent) },
})

export type RoomAction = typeof RoomAction.Type

export class RoomError extends Schema.TaggedError<RoomError>()('RoomError', {
  reason: Schema.Literals([
    'Off',
    'Changed',
    'Split',
    'CollaborationOff',
    'TooLong',
    'TooManyMentions',
    'NotMember',
    'Working',
  ]),
  threads: Schema.optionalKey(Schema.Array(ThreadId)),
}) {}

export const ChangeRoom = Schema.Struct({ ...target, action: RoomAction })

export type ChangeRoom = typeof ChangeRoom.Type

export const ReadRoomPosts = Schema.Struct({
  ...target,
  before: Schema.optionalKey(Schema.Natural),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: roomLimits.page })),
})

export type ReadRoomPosts = typeof ReadRoomPosts.Type

export const PostToRoom = Schema.Struct({
  ...target,
  room: RoomId,
  post: RoomPostId,
  text: Schema.NonEmptyString,
  mentions: Schema.Array(SubmittedMention),
  resend: Schema.optionalKey(Schema.Literal(true)),
})

export type PostToRoom = typeof PostToRoom.Type

export const RoomFailure = Schema.Union([RoomError, WorkspaceError])

export type RoomFailure = typeof RoomFailure.Type

export const roomRpcs = [
  Rpc.make('ReadRoomPosts', { payload: ReadRoomPosts, success: RoomPage, error: RoomFailure }),
  Rpc.make('PostToRoom', { payload: PostToRoom, success: RoomPost, error: RoomFailure }),
  Rpc.make('ChangeRoom', { payload: ChangeRoom, error: RoomFailure }),
  Rpc.make('ReadFinishedTasks', {
    payload: ReadFinishedTasks,
    success: FinishedTasks,
    error: RoomFailure,
  }),
  Rpc.make('ReadTeamAudience', {
    payload: RoomSummary,
    success: TeamAudience,
    error: RoomFailure,
  }),
  Rpc.make('StopTeam', { payload: StopTeam, success: StoppedTeam, error: RoomFailure }),
]

export const roomLiveRpcs = [
  Rpc.make('WatchBoard', {
    payload: BoardTarget,
    success: BoardFrame,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('WatchRoom', {
    payload: target,
    success: RoomFrame,
    error: WorkspaceError,
    stream: true,
  }),
]
