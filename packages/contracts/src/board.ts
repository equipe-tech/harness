import { Effect, Schema } from 'effect'

import { RoomId, RunId, ThreadId } from './ids.ts'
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

export const ParkedBoardWait = Schema.Struct({
  ...BoardWait.fields,
  title: Schema.optionalKey(ThreadTitle),
})

export type ParkedBoardWait = typeof ParkedBoardWait.Type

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
})

export type BoardAudience = typeof BoardAudience.Type

export const BoardOpening = Schema.Struct({ criteria: Schema.optionalKey(summary) })

export type BoardOpening = typeof BoardOpening.Type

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

const startLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: boardLimits.starts }))

export const BoardStart = Schema.Struct({
  peers: Schema.NonEmptyArray(peerSpec).check(Schema.isMaxLength(boardLimits.starts)),
  limit: Schema.optionalKey(startLimit),
})

export type BoardStart = typeof BoardStart.Type

export const BoardExpansion = Schema.Struct({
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
  task: BoardTaskId,
  attempt: AttemptId,
  member: ThreadId,
  title: ThreadTitle,
  expected: summary,
  uncertain: Schema.Array(Schema.NonEmptyString),
})

export const BoardProposal = Schema.TaggedUnion({
  Open: { audience: BoardAudience, criteria: Schema.optionalKey(summary) },
  Peers: {
    audience: BoardAudience,
    limit: startLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(boardLimits.starts))),
  },
  Resume: {
    members: Schema.NonEmptyArray(Schema.Struct({ member: ThreadId, stoppedAt: Schema.Natural })),
  },
  Recover: BoardRecovery.fields,
  Criteria: {
    objective: ObjectiveId,
    generation: Schema.Natural,
    criteria: Schema.NullOr(summary),
  },
})

export type BoardProposal = typeof BoardProposal.Type

export const BoardTask = Schema.Struct({
  id: BoardTaskId,
  version: Schema.Natural,
  author: ThreadId,
  title: ThreadTitle,
  expected: summary,
  needs,
  guaranteed: Schema.optionalKey(Schema.Literal(true)),
  lastEdit: Schema.optionalKey(Schema.Struct({ member: ThreadId, reason: summary })),
  lastResolution: Schema.optionalKey(
    Schema.Struct({ reason: summary, member: ThreadId, resolution: summary }),
  ),
  state: Schema.TaggedUnion({
    Open: {},
    Claimed: attempt,
    Blocked: { reason: summary, member: ThreadId, attempt: AttemptId },
    Suspended: attempt,
    Completed: { ...attempt, result: summary, evidence: summary },
    Cancelled: { reason: summary },
  }),
})

export type BoardTask = typeof BoardTask.Type

const claim = { task: BoardTaskId, attempt: AttemptId }
const reading = { task: BoardTaskId, version: Schema.Natural }

const BoardDraft = Schema.Struct({
  name: Schema.optionalKey(key),
  title: ThreadTitle,
  expected: summary,
  needs: Schema.Array(key).check(Schema.isUnique(), Schema.isMaxLength(boardLimits.tasks - 1)),
  guaranteed: Schema.optionalKey(Schema.Literal(true)),
  claim: Schema.optionalKey(Schema.Literal(true)),
})

export type BoardDraft = typeof BoardDraft.Type

export const BoardAction = Schema.TaggedUnion({
  Create: {
    tasks: Schema.NonEmptyArray(BoardDraft).check(Schema.isMaxLength(boardLimits.tasks)),
  },
  Edit: {
    ...reading,
    title: Schema.optionalKey(ThreadTitle),
    expected: Schema.optionalKey(summary),
    needs: Schema.optionalKey(needs),
    reason: summary,
  },
  Claim: { task: Schema.optionalKey(BoardTaskId) },
  Block: { ...claim, reason: summary },
  Resolve: { ...claim, resolution: summary },
  Release: claim,
  Complete: { ...claim, result: summary, evidence: summary },
  Cancel: { ...reading, reason: summary, replacedBy: Schema.optionalKey(needs) },
})

export type BoardAction = typeof BoardAction.Type

const settlements = [
  BoardAction.cases.Block,
  BoardAction.cases.Release,
  BoardAction.cases.Complete,
] as const

const BoardSettlement = Schema.Union(settlements)

export type BoardSettlement = typeof BoardSettlement.Type

export const settlesAttempt = Schema.is(BoardSettlement)

const Guarantee = Schema.TaggedStruct('Guarantee', { criteria: summary, tasks: needs })

export type BoardGuarantee = typeof Guarantee.Type

export const BoardCriteria = Schema.Struct({
  action: Schema.TaggedStruct('Criteria', { criteria: Schema.NullOr(summary) }),
})

export type BoardCriteria = typeof BoardCriteria.Type

const planActions = [
  BoardAction.cases.Create,
  BoardAction.cases.Edit,
  BoardAction.cases.Cancel,
  Guarantee,
] as const

export const BoardMemberPlan = Schema.Struct({
  action: Schema.Union(planActions),
})

export const BoardPlan = Schema.Struct({
  action: Schema.Union([...planActions, BoardCriteria.fields.action]),
})

export const BoardMemberWork = Schema.Struct({
  action: Schema.Union([BoardAction.cases.Claim, BoardAction.cases.Resolve, ...settlements]),
})

export const BoardRecover = Schema.Struct({
  action: Schema.TaggedStruct('Recover', claim),
})

export type BoardRecover = typeof BoardRecover.Type

export const BoardWork = Schema.Struct({
  action: Schema.Union([BoardMemberWork.fields.action, BoardRecover.fields.action]),
})

export const BoardInvite = Schema.Struct({
  members: Schema.NonEmptyArray(ThreadId).check(
    Schema.isUnique(),
    Schema.isMaxLength(boardLimits.starts),
  ),
})

export type BoardInvite = typeof BoardInvite.Type

export const BoardReceipt = Schema.Struct({
  objective: ObjectiveId,
  revision: Schema.Natural,
  created: Schema.optionalKey(Schema.Array(BoardTaskId)),
  task: Schema.optionalKey(BoardTaskId),
  version: Schema.optionalKey(Schema.Natural),
  attempt: Schema.optionalKey(AttemptId),
  claimed: Schema.optionalKey(BoardTask),
})

export type BoardReceipt = typeof BoardReceipt.Type

export const BoardReview = Schema.Struct({
  version: Schema.Natural,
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
  origin: ThreadId,
  members: Schema.Array(Schema.Struct({ id: ThreadId, title: Schema.NullOr(Schema.String) })),
  review: Schema.optionalKey(
    Schema.Struct({
      criteria: summary,
      reviewer: Schema.NullOr(ThreadId),
      version: Schema.Natural,
      status: Schema.Literals(['Working', 'Ready', 'Sealed']),
    }),
  ),
  tasks: Schema.Array(BoardTask),
  ready: Schema.Array(BoardTaskId),
  stopped: Schema.Array(BoardTaskId),
})

export type BoardSnapshot = typeof BoardSnapshot.Type

const boardCursor = Schema.Struct({
  revision: Schema.Natural,
  offset: Schema.Int.check(Schema.isGreaterThan(0)),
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
    'Uncertain',
    'HasDependents',
    'GuaranteeActive',
    'Stopped',
    'KeptStopped',
    'AlreadyStarted',
  ]),
  work: Schema.optionalKey(Schema.Array(Schema.String)),
  task: Schema.optionalKey(BoardTask),
}) {}
