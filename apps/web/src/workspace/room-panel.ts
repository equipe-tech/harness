import { BoardTaskId } from '@harness/contracts/board'
import { BoardTaskRow, FinishedTasks } from '@harness/contracts/board-view'
import { GroupThreads } from '@harness/contracts/coordination'
import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { RoomSummary } from '@harness/contracts/room'
import {
  PostToRoom,
  RoomAction,
  RoomFailure,
  RoomId,
  RoomPost,
  RoomPostId,
} from '@harness/contracts/room'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { PlaceThreads } from '@harness/contracts/thread-placement'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { AppModel } from '../app-state.ts'
import { Trigger } from './composer-trigger.ts'
import { coversThread } from './inbox.ts'
import { MessageDraft } from './message-draft.ts'
import { groupDraftKey } from './new-chat-draft.ts'
import { RoomPostFailure, RoomReason } from './room-failure.ts'
import { isRoomMember } from './room-members.ts'
import { LostRoom, TeamPrompt } from './team-prompt.ts'
import { coversCoordinator, shownBoard, shownChannel, shownRoom } from './worker-panel.ts'

export const RoomKey = Schema.NonEmptyString

export const roomKey = ({ project, group }: RoomSummary) => groupDraftKey(project, group)

export const OutgoingPost = Schema.Struct({
  request: PostToRoom,
  message: MessageDraft,
  status: Schema.Literals(['Saving', 'Sending', 'Failed']),
  reason: Schema.NullOr(RoomPostFailure),
  since: Schema.Natural,
  unconfirmed: Schema.Boolean,
})

export const RoomDraft = Schema.Struct({
  message: MessageDraft,
  trigger: Trigger,
  cut: Schema.Boolean,
  outgoing: Schema.NullOr(OutgoingPost),
})

export type RoomDraft = typeof RoomDraft.Type

const RoomEdit = Schema.TaggedUnion({
  Group: { request: GroupThreads },
  Place: { request: PlaceThreads },
})

export const RoomLoss = Schema.Struct({
  edit: RoomEdit,
  rooms: Schema.Array(LostRoom),
  sending: Schema.Boolean,
  error: Schema.NullOr(Schema.Literals(['Changed', 'Unavailable'])),
})

export type RoomLoss = typeof RoomLoss.Type

export const RoomQuestion = Schema.Struct({ thread: ThreadId, sequence: ThreadSequence })

const OlderPosts = Schema.Struct({
  room: RoomId,
  key: RoomKey,
  before: Schema.Natural,
  streamStart: Schema.optionalKey(Schema.Natural),
  generation: Schema.optionalKey(Schema.Natural),
  posts: Schema.Array(RoomPost),
  hasMore: Schema.Boolean,
  status: Schema.Literals(['Idle', 'Loading', 'Failed']),
})

const RoomChange = Schema.Struct({
  request: Schema.Natural,
  action: RoomAction,
  error: Schema.NullOr(RoomReason),
})

const RoomMenu = Schema.Struct({
  name: Schema.Literals(['Room', 'Paused']),
  room: RoomId,
})

export const BoardScope = Schema.Struct({ key: RoomKey, room: RoomId })

export type BoardScope = typeof BoardScope.Type

export const BoardChoice = Schema.Struct({
  ...BoardScope.fields,
  task: Schema.NullOr(BoardTaskId),
  finished: Schema.Boolean,
  older: Schema.NullOr(
    Schema.Struct({ ...FinishedTasks.fields, tasks: Schema.Array(BoardTaskRow) }),
  ),
  loading: Schema.Literals(['Idle', 'Loading', 'Failed']),
})

export type BoardChoice = typeof BoardChoice.Type

const TeamStop = Schema.Struct({
  room: RoomId,
  sending: Schema.Boolean,
  failure: Schema.NullOr(RoomReason),
  unconfirmed: Schema.Array(ThreadId),
  complete: Schema.Boolean,
  stopped: Schema.Literals(['No', 'Confirmed', 'SeenIdle']),
})

export type TeamStop = typeof TeamStop.Type

export const RoomOrigin = Schema.Literals(['Group', 'Thread'])

const deliveries = Schema.requiredKey(RoomPost.fields.deliveries)

export const RoomPanel = Schema.Struct({
  drafts: Schema.Record(RoomKey, RoomDraft),
  accepted: Schema.Record(
    RoomKey,
    Schema.Array(Schema.Struct({ ...RoomPost.fields, room: RoomId })),
  ),
  unsaved: Schema.Array(RoomKey),
  saving: Schema.Natural,
  failedSaves: Schema.Array(RoomKey),
  older: Schema.NullOr(OlderPosts),
  olderSequence: Schema.Natural,
  question: Schema.Union([RoomQuestion, Schema.Literals(['First', 'None'])]),
  answering: Schema.NullOr(Schema.Struct({ thread: ThreadId, toolCallId: ToolCallId })),
  threadAnswer: Schema.NullOr(Schema.Struct({ ...RoomQuestion.fields, toolCallId: ToolCallId })),
  changes: Schema.Record(RoomKey, RoomChange),
  changeSequence: Schema.Natural,
  turningOff: Schema.NullOr(RoomKey),
  confirmedRoom: Schema.NullOr(RoomId),
  resending: Schema.NullOr(RoomPostId),
  resends: Schema.Array(
    Schema.Struct({
      key: RoomKey,
      room: RoomId,
      post: RoomPostId,
      error: Schema.NullOr(RoomFailure),
      generation: Schema.Natural,
      deliveries,
      receipt: Schema.optionalKey(Schema.Struct({ before: deliveries, deliveries })),
    }),
  ),
  loss: Schema.NullOr(RoomLoss),
  team: Schema.NullOr(TeamPrompt),
  restores: Schema.Array(ThreadId),
  unfolded: Schema.NullOr(Schema.Boolean),
  finished: Schema.Boolean,
  origin: Schema.NullOr(Schema.Struct({ from: RoomOrigin, key: RoomKey })),
  menu: Schema.NullOr(RoomMenu),
  board: Schema.NullOr(BoardChoice),
  teamStops: Schema.Record(RoomKey, TeamStop),
})

export type RoomPanel = typeof RoomPanel.Type

export const initialRooms = (drafts: RoomPanel['drafts']): RoomPanel => ({
  drafts,
  accepted: {},
  unsaved: [],
  saving: 0,
  failedSaves: [],
  older: null,
  olderSequence: 0,
  question: 'First',
  answering: null,
  threadAnswer: null,
  changes: {},
  changeSequence: 0,
  turningOff: null,
  confirmedRoom: null,
  resending: null,
  resends: [],
  loss: null,
  team: null,
  restores: [],
  unfolded: null,
  finished: false,
  origin: null,
  menu: null,
  board: null,
  teamStops: {},
})

type PanelState = Pick<AppModel, 'workerPanel' | 'inboxOpen' | 'settings'>

export const onScreenRoom = (state: PanelState) =>
  coversThread(state) ? null : shownRoom(state.workerPanel)

export const onScreenBoard = (state: PanelState) =>
  coversThread(state) ? null : shownBoard(state.workerPanel)

export const onScreenChannel = (state: PanelState) =>
  coversThread(state) ? null : shownChannel(state.workerPanel)

type QuestionState = PanelState & Pick<AppModel, 'archives' | 'rooms' | 'overlaidPanel'>

export const openRoomQuestion = (state: QuestionState, member: ThreadSummary) => {
  const room = onScreenRoom(state)
  const { question } = state.rooms

  return (
    room !== null &&
    typeof question !== 'string' &&
    question.thread === member.id &&
    member.status === 'Waiting' &&
    member.alert?.kind === 'Waiting' &&
    member.alert.sequence === question.sequence &&
    isRoomMember(member, room, state.archives[member.id])
  )
}

export const questionOwner = (
  state: QuestionState,
  member: ThreadSummary,
  threadOpen: boolean,
): 'Thread' | 'Panel' => {
  if (!threadOpen) {
    return 'Panel'
  }

  if (!openRoomQuestion(state, member)) {
    return 'Thread'
  }

  const { answering, threadAnswer } = state.rooms

  if (answering?.thread === member.id) {
    return 'Panel'
  }

  if (threadAnswer?.thread === member.id && threadAnswer.sequence === member.alert?.sequence) {
    return 'Thread'
  }

  return coversCoordinator(state.workerPanel, state.overlaidPanel) ? 'Panel' : 'Thread'
}
