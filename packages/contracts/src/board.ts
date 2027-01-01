import { Schema } from 'effect'

import { InputId, RoomId, RunId, ThreadId } from './ids.ts'
import { CreateThread } from './thread-input.ts'
import { ThreadTitle } from './thread-organization.ts'

export const boardLimits = { starts: 8, tasks: 128, mutations: 32 }

const key = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(128))

export const ObjectiveId = key.pipe(Schema.brand('ObjectiveId'))

export type ObjectiveId = typeof ObjectiveId.Type

export const BoardTaskId = key.pipe(Schema.brand('BoardTaskId'))

export type BoardTaskId = typeof BoardTaskId.Type

export const BoardWait = Schema.Struct({
  until: Schema.Literals(['Ready', 'Help', 'Review']),
  task: Schema.optionalKey(BoardTaskId),
})

export type BoardWait = typeof BoardWait.Type

export const AttemptId = key.pipe(Schema.brand('AttemptId'))

export type AttemptId = typeof AttemptId.Type

const summary = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(2000))

const needs = Schema.Array(BoardTaskId).check(
  Schema.isUnique(),
  Schema.isMaxLength(boardLimits.tasks - 1),
)

export const BoardAudience = Schema.Struct({
  project: Schema.NonEmptyString,
  group: Schema.NonEmptyString,
  room: RoomId,
  members: Schema.NonEmptyArray(ThreadId).check(Schema.isUnique()),
  sequence: Schema.Natural,
  revision: Schema.Natural,
})

export type BoardAudience = typeof BoardAudience.Type

export const BoardGoal = Schema.Struct({ goal: summary, criteria: summary })

export type BoardGoal = typeof BoardGoal.Type

const peerSpec = Schema.Struct({
  title: ThreadTitle,
  task: summary,
  checkout: Schema.Literals(['current', 'new']),
  base: Schema.optionalKey(Schema.NonEmptyString),
  branch: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.optionalKey(Schema.NonEmptyString),
  thinking: Schema.optionalKey(Schema.NonEmptyString),
  speed: Schema.optionalKey(Schema.NonEmptyString),
})

export const BoardStart = Schema.Struct({
  revision: Schema.Natural,
  peers: Schema.NonEmptyArray(peerSpec).check(Schema.isMaxLength(boardLimits.starts)),
})

export type BoardStart = typeof BoardStart.Type

export const BoardExpansion = Schema.Struct({
  objective: ObjectiveId,
  command: BoardStart,
  placements: Schema.NonEmptyArray(
    Schema.Struct({
      target: ThreadId,
      title: ThreadTitle,
      create: CreateThread,
      repository: Schema.optionalKey(Schema.NonEmptyString),
    }),
  ).check(Schema.isMaxLength(boardLimits.starts)),
})

export type BoardExpansion = typeof BoardExpansion.Type

const attempt = { attempt: AttemptId, member: ThreadId, run: RunId }

const BoardRecovery = Schema.Struct({
  objective: ObjectiveId,
  revision: Schema.Natural,
  task: BoardTaskId,
  ...attempt,
  title: ThreadTitle,
  expected: summary,
})

export type BoardRecovery = typeof BoardRecovery.Type

export const BoardProposal = Schema.Struct({
  inputId: InputId,
  audience: BoardAudience,
  expansion: Schema.optionalKey(BoardExpansion),
  recovery: Schema.optionalKey(BoardRecovery),
  ...BoardGoal.fields,
})

export type BoardProposal = typeof BoardProposal.Type

export const BoardTask = Schema.Struct({
  id: BoardTaskId,
  author: ThreadId,
  title: ThreadTitle,
  expected: summary,
  needs,
  lastResolution: Schema.optionalKey(
    Schema.Struct({ reason: summary, member: ThreadId, resolution: summary }),
  ),
  state: Schema.TaggedUnion({
    Open: {},
    Claimed: attempt,
    Blocked: { reason: summary, member: ThreadId },
    Suspended: attempt,
    Completed: { ...attempt, result: summary, evidence: summary },
    Cancelled: { reason: summary },
  }),
})

export type BoardTask = typeof BoardTask.Type

const claim = { task: BoardTaskId, attempt: AttemptId }

export const BoardAction = Schema.TaggedUnion({
  Create: { title: ThreadTitle, expected: summary, needs },
  Link: { task: BoardTaskId, needs },
  Claim: { task: Schema.optionalKey(BoardTaskId) },
  Block: { ...claim, reason: summary },
  Resolve: { task: BoardTaskId, resolution: summary },
  Release: claim,
  Complete: { ...claim, result: summary, evidence: summary },
  Cancel: { task: BoardTaskId, reason: summary },
})

export type BoardAction = typeof BoardAction.Type

export const BoardPlan = Schema.Struct({
  revision: Schema.Natural,
  action: Schema.Union([BoardAction.cases.Create, BoardAction.cases.Link]),
})

export type BoardPlan = typeof BoardPlan.Type

export const BoardMemberWork = Schema.Struct({
  revision: Schema.Natural,
  action: Schema.Union([
    BoardAction.cases.Claim,
    BoardAction.cases.Block,
    BoardAction.cases.Release,
    BoardAction.cases.Resolve,
    BoardAction.cases.Complete,
  ]),
})

export const BoardRecover = Schema.Struct({
  revision: Schema.Natural,
  action: Schema.TaggedStruct('Recover', claim),
})

export type BoardRecover = typeof BoardRecover.Type

export const BoardWork = Schema.Struct({
  revision: Schema.Natural,
  action: Schema.Union([BoardMemberWork.fields.action, BoardRecover.fields.action]),
})

export const BoardMutation = Schema.Struct({
  objective: ObjectiveId,
  revision: Schema.Natural,
  action: BoardAction,
})

export type BoardMutation = typeof BoardMutation.Type

export const BoardInvite = Schema.Struct({
  revision: Schema.Natural,
  member: ThreadId,
})

export const BoardInvitation = Schema.Struct({
  objective: ObjectiveId,
  ...BoardInvite.fields,
})

export type BoardInvitation = typeof BoardInvitation.Type

export const BoardReceipt = Schema.Struct({
  objective: ObjectiveId,
  revision: Schema.Natural,
  task: Schema.optionalKey(BoardTaskId),
  inputId: Schema.optionalKey(InputId),
  attempt: Schema.optionalKey(AttemptId),
})

export type BoardReceipt = typeof BoardReceipt.Type

export const BoardReview = Schema.Struct({
  revision: Schema.Natural,
  generation: Schema.Natural,
  assessment: summary,
  report: summary,
})

export type BoardReview = typeof BoardReview.Type

export const BoardReport = Schema.Struct({
  objective: ObjectiveId,
  revision: Schema.Natural,
  deliveryId: key,
  text: summary,
})

export const BoardSnapshot = Schema.Struct({
  objective: ObjectiveId,
  revision: Schema.Natural,
  ...BoardGoal.fields,
  origin: ThreadId,
  review: Schema.optionalKey(
    Schema.Struct({
      reviewer: Schema.NullOr(ThreadId),
      generation: Schema.Natural,
      status: Schema.Literals(['Working', 'Ready', 'Sealed']),
    }),
  ),
  paused: Schema.Boolean,
  tasks: Schema.Array(BoardTask),
  ready: Schema.Array(BoardTaskId),
})

export type BoardSnapshot = typeof BoardSnapshot.Type

const boardCursor = Schema.Struct({
  revision: Schema.Natural,
  offset: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThan(boardLimits.tasks)),
})

export const BoardRead = Schema.Struct({ cursor: Schema.optionalKey(boardCursor) })

export const BoardPage = Schema.Struct({
  ...BoardSnapshot.fields,
  next: Schema.optionalKey(boardCursor),
})

export type BoardPage = typeof BoardPage.Type

export class BoardError extends Schema.TaggedError<BoardError>()('BoardError', {
  reason: Schema.Literals([
    'InvalidInput',
    'Unavailable',
    'Denied',
    'RoomOff',
    'Conflict',
    'Changed',
    'Limit',
    'NotFound',
    'NotReady',
    'InvalidDependency',
    'NotOwner',
    'Busy',
  ]),
}) {}
