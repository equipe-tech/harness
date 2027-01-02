import { BoardTaskId } from '@harness/contracts/board'
import { FinishedTasks, StoppedTeam, TeamAudience } from '@harness/contracts/board-view'
import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  RoomFailure,
  RoomHours,
  RoomId,
  RoomPage,
  RoomPost,
  RoomPostId,
  RoomSummary,
} from '@harness/contracts/room'
import { TeamLimitPercent } from '@harness/contracts/team-limit'
import { Schema } from 'effect'

import { FileRejections } from './attachment-draft.ts'
import { ShownRow } from './components/ComposerDrawer.ts'
import { Caret, Trigger } from './composer-trigger.ts'
import { ChipTarget, MessageDraft } from './message-draft.ts'
import { RoomReason } from './room-failure.ts'
import { BoardScope, RoomKey, RoomLoss, RoomOrigin, RoomPanel, RoomQuestion } from './room-panel.ts'
import { LostRoom } from './team-prompt.ts'
import { RoomTab } from './worker-panel.ts'

const key = RoomKey
const post = { key, post: RoomPostId }
const older = { key, before: Schema.Natural }
const board = BoardScope.fields
const olderTasks = { ...board, before: Schema.Natural }
const answer = { thread: ThreadId, toolCallId: ToolCallId }

export const roomMessages = {
  OpenedRoom: { ...RoomSummary.fields, from: RoomOrigin, tab: Schema.optionalKey(RoomTab) },
  ToggledBoardTask: { ...board, task: BoardTaskId },
  ToggledFinishedTasks: board,
  RequestedOlderTasks: olderTasks,
  LoadedOlderTasks: { ...olderTasks, page: FinishedTasks },
  FailedOlderTasks: olderTasks,
  RetriedBoard: board,
  RequestedTeamStop: { key },
  StoppedTeam: { ...board, result: StoppedTeam },
  FailedTeamStop: { ...board, reason: RoomReason },
  RequestedMemberStop: { id: ThreadId },
  SettledStops: {},
  MissedRoomOpener: { id: ThreadId },
  RequestedRoomOn: { key },
  PickedTeamLimit: { key, room: RoomId, percent: Schema.NullOr(TeamLimitPercent) },
  PickedRoomBudget: { key, room: RoomId, hours: Schema.NullOr(RoomHours) },
  RequestedRoomOff: { key, room: RoomId },
  ClosedRoomOff: {},
  ConfirmedRoomOff: { key, room: RoomId, sequence: Schema.Natural },
  SettledRoomChange: { key, request: Schema.Natural, error: Schema.NullOr(RoomReason) },
  SawRoomOn: { key, request: Schema.Natural },
  EditedRoomDraft: {
    key,
    base: Schema.NullOr(RoomPostId),
    message: MessageDraft,
    caret: Caret,
    rejected: FileRejections,
  },
  MovedRoomCaret: { key, base: Schema.NullOr(RoomPostId), caret: Caret },
  HighlightedRoomRow: { key, row: Schema.NullOr(Schema.String), trigger: Trigger.cases.Open },
  ClosedRoomDrawer: { key, trigger: Trigger.cases.Open },
  PickedRoomMention: {
    key,
    label: Schema.NonEmptyString,
    target: ChipTarget.cases.Thread,
    clicked: Schema.optionalKey(Schema.Literal(true)),
  },
  EnteredRoomDraft: { ...post, shown: Schema.NullOr(ShownRow) },
  SubmittedRoomPost: post,
  SavedRoomPost: { ...post, saved: Schema.Boolean },
  AcceptedRoomPost: { key, post: RoomPost },
  ReplacedRoomPost: post,
  RejectedRoomPost: { ...post, reason: RoomFailure },
  CheckedRoomPost: { ...post, page: Schema.NullOr(RoomPage) },
  EchoedRoomPost: post,
  ElapsedRoomSaveDelay: {},
  CaughtUpRoom: { key, room: Schema.NullOr(RoomId), total: Schema.NullOr(Schema.Natural) },
  MissedRoomPost: post,
  RetriedRoomPost: post,
  ReopenedRoomPost: post,
  DiscardedRoomPost: post,
  ResentRoomPost: post,
  SettledRoomResend: {
    ...post,
    room: RoomId,
    error: Schema.NullOr(RoomFailure),
    deliveries: RoomPost.fields.deliveries,
  },
  ExpiredRoomResends: {},
  SettledRoomDraftSave: { key, saved: Schema.Boolean },
  DroppedOlderPosts: { key },
  UpdatedOlderDeliveries: { key },
  RequestedOlderPosts: older,
  LoadedOlderPosts: {
    ...older,
    request: Schema.Natural,
    room: RoomId,
    posts: RoomPage.fields.posts,
    hasOlder: Schema.Boolean,
  },
  FailedOlderPosts: { ...older, request: Schema.Natural },
  OpenedRoomQuestion: RoomQuestion.fields,
  ToggledRoomQuestion: RoomQuestion.fields,
  ToggledRoomMembers: {},
  ToggledRoomFinished: {},
  ChangedRoomMenu: { menu: RoomPanel.fields.menu },
  ChangedLimitSubmenu: { room: RoomId, open: Schema.Boolean },
  SubmittedRoomAnswer: { key, ...answer, inputId: InputId },
  SettledRoomAnswer: { key, ...answer, accepted: Schema.Boolean },
  LostRoomAnswer: answer,
  LostThreadAnswer: answer,
  LostRoomQuestion: RoomQuestion.fields,
  CountedLostPosts: { sequence: Schema.Natural, rooms: RoomLoss.fields.rooms },
  FailedLostPosts: { sequence: Schema.Natural },
  ConfirmedRoomLoss: { sequence: Schema.Natural },
  ClosedRoomLoss: { sequence: Schema.Natural },
  RefusedRoomLoss: { sequence: Schema.Natural },
  ReadTeamPrompt: {
    sequence: Schema.Natural,
    audience: TeamAudience,
    lost: Schema.Array(LostRoom),
  },
  FailedTeamPrompt: { sequence: Schema.Natural, reason: RoomReason },
  ConfirmedTeamPrompt: { sequence: Schema.Natural },
  ClosedTeamPrompt: { sequence: Schema.Natural },
  SettledTeamPrompt: { sequence: Schema.Natural, failure: Schema.NullOr(RoomFailure) },
  ResumedRestores: {},
  OpenedMemberCommands: { id: ThreadId },
}
