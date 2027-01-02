import { Schema } from 'effect'

import { BoardTask, BoardTaskId, boardLimits } from './board.ts'
import { ThreadGroup } from './coordination.ts'
import { RoomId, ThreadId } from './ids.ts'
import { ThreadTitle } from './thread-organization.ts'

export const BoardAttention = Schema.Struct({
  reason: Schema.Literals(['Stopped', 'Reviewer']),
  thread: Schema.optionalKey(ThreadId),
})

export type BoardAttention = typeof BoardAttention.Type

export const BoardChannel = Schema.Struct({
  room: RoomId,
  member: ThreadId,
  attention: Schema.Array(BoardAttention),
})

export type BoardChannel = typeof BoardChannel.Type

const scope = { project: Schema.NonEmptyString, group: ThreadGroup.fields.id, room: RoomId }
const reader = { ...scope, member: ThreadId }

export const BoardTarget = Schema.Struct({ ...reader, task: Schema.optionalKey(BoardTaskId) })

export type BoardTarget = typeof BoardTarget.Type

export const ReadFinishedTasks = Schema.Struct({ ...reader, before: Schema.Natural })

export type ReadFinishedTasks = typeof ReadFinishedTasks.Type

const text = BoardTask.fields.expected
const attributed = { member: ThreadId }

const BoardStop = Schema.Literals(['ByUser', 'Unexpected'])

export type BoardStop = typeof BoardStop.Type

export const blockedReasonLimit = 200

export const BoardTaskRow = Schema.Struct({
  id: BoardTaskId,
  author: ThreadId,
  title: ThreadTitle,
  ready: Schema.Boolean,
  stopped: Schema.optionalKey(BoardStop),
  guaranteed: BoardTask.fields.guaranteed,
  state: Schema.TaggedUnion({
    Open: {},
    Claimed: attributed,
    Suspended: attributed,
    Blocked: {
      ...attributed,
      reason: Schema.NonEmptyString.check(Schema.isMaxLength(blockedReasonLimit)),
    },
    Completed: attributed,
    Cancelled: {},
  }),
})

export type BoardTaskRow = typeof BoardTaskRow.Type

const BoardTaskDetail = Schema.Struct({
  ...BoardTaskRow.fields,
  expected: text,
  needs: Schema.Array(
    Schema.Struct({
      id: BoardTaskId,
      title: ThreadTitle,
      state: Schema.Literals(['Open', 'Claimed', 'Suspended', 'Blocked', 'Completed', 'Cancelled']),
    }),
  ),
  lastEdit: BoardTask.fields.lastEdit,
  lastResolution: BoardTask.fields.lastResolution,
  outcome: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ reason: text }),
      Schema.Struct({ result: text, evidence: text }),
    ]),
  ),
})

export const finishedPageSize = 20

export const FinishedTasks = Schema.Struct({
  tasks: Schema.Array(BoardTaskRow).check(Schema.isMaxLength(finishedPageSize)),
  before: Schema.optionalKey(Schema.Natural),
})

export type FinishedTasks = typeof FinishedTasks.Type

export const BoardFrame = Schema.TaggedUnion({
  Off: {},
  Opened: {
    room: RoomId,
    revision: Schema.Natural,
    title: Schema.NonEmptyString,
    origin: ThreadId,
    open: Schema.Array(BoardTaskRow).check(Schema.isMaxLength(boardLimits.tasks)),
    finished: FinishedTasks,
    attention: Schema.Array(BoardAttention),
    guarantee: Schema.optionalKey(
      Schema.Struct({
        criteria: text,
        reviewer: Schema.NullOr(ThreadId),
        status: Schema.Literals(['Working', 'Ready', 'Sealed']),
      }),
    ),
    detail: Schema.optionalKey(BoardTaskDetail),
  },
})

export type BoardFrame = typeof BoardFrame.Type

export const TeamAudience = Schema.Struct({
  room: RoomId,
  readers: Schema.Array(Schema.Struct({ thread: ThreadId, title: Schema.NullOr(Schema.String) })),
  posts: Schema.Natural,
  openTasks: Schema.Natural,
  reports: Schema.Natural,
})

export type TeamAudience = typeof TeamAudience.Type

export const StopTeam = Schema.Struct({ ...scope, member: Schema.optionalKey(ThreadId) })

export type StopTeam = typeof StopTeam.Type

export const StoppedMember = Schema.Struct({
  thread: ThreadId,
  title: Schema.NullOr(Schema.String),
  result: Schema.Literals(['Stopped', 'AlreadyStopped', 'Continued', 'Unconfirmed']),
})

export type StoppedMember = typeof StoppedMember.Type

export const StoppedTeam = Schema.Struct({
  members: Schema.Array(StoppedMember),
  complete: Schema.Boolean,
})

export type StoppedTeam = typeof StoppedTeam.Type
