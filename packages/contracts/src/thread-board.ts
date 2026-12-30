import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { LaneTitle } from './lane-title.ts'
import { ThreadSequence } from './thread-event.ts'
import { ToolKind } from './thread-timeline.ts'
import { WorkspaceError } from './workspace-error.ts'

const PlanLane = Schema.Struct({
  title: LaneTitle.annotate({
    description: 'Two to four words that name the work. Each lane needs its own title.',
  }),
  state: Schema.optionalKey(
    Schema.Literals(['planned', 'working', 'done', 'needs_user']).annotate({
      description:
        'planned is the default. working is for work that you do yourself. needs_user is a step that waits for the user. A worker with the same lane name sets the state of its lane.',
    }),
  ),
  after: Schema.optionalKey(
    Schema.Array(LaneTitle).annotate({
      description:
        'The titles of earlier lanes that this one waits for. Omit it to wait for all the lanes before it.',
    }),
  ),
})

export const BoardPlan = Schema.Struct({
  title: LaneTitle.annotate({ description: 'Two to four words that name the whole work.' }),
  summary: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(320)).annotate({
      description: 'One or two sentences on where the work stands and what comes next.',
    }),
  ),
  lanes: Schema.Array(PlanLane).check(Schema.isMaxLength(60)),
})

export type BoardPlan = typeof BoardPlan.Type

const CommandIntent = Schema.Literals(['Push', 'Commit', 'Test', 'Check', 'Build', 'Install'])

export type CommandIntent = typeof CommandIntent.Type

export const BoardWorker = Schema.Struct({
  id: ThreadId,
  added: Schema.Natural,
  removed: Schema.Natural,
  files: Schema.Natural,
  step: Schema.optionalKey(
    Schema.Struct({
      kind: ToolKind,
      target: Schema.String,
      intent: Schema.optionalKey(CommandIntent),
    }),
  ),
  question: Schema.optionalKey(Schema.String),
  report: Schema.optionalKey(Schema.String),
  assignedAt: Schema.optionalKey(ThreadSequence),
})

export type BoardWorker = typeof BoardWorker.Type

export const ThreadBoard = Schema.Struct({
  id: ThreadId,
  plan: Schema.NullOr(BoardPlan),
  workers: Schema.Array(BoardWorker),
})

export type ThreadBoard = typeof ThreadBoard.Type

export const boardRpcs = [
  Rpc.make('GetBoardSetting', { success: Schema.Boolean, error: WorkspaceError }),
  Rpc.make('SetBoardSetting', {
    payload: { enabled: Schema.Boolean },
    success: Schema.Boolean,
    error: WorkspaceError,
  }),
] as const

export const WatchThreadBoard = Rpc.make('WatchThreadBoard', {
  payload: { id: ThreadId },
  success: ThreadBoard,
  error: WorkspaceError,
  stream: true,
})
