import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { RunId, ThreadId } from './ids.ts'
import { DiffFiles } from './pull-request-detail.ts'
import { ThreadSequence } from './thread-event.ts'
import { WorkspaceError } from './workspace-error.ts'

export const RunChange = Schema.Struct({
  runId: RunId,
  sequence: ThreadSequence,
  files: Schema.Natural,
  additions: Schema.Natural,
  deletions: Schema.Natural,
  tooLarge: Schema.optionalKey(Schema.Literal(true)),
})

export type RunChange = typeof RunChange.Type

export const runChangeRpcs = [
  Rpc.make('GetRunChanges', {
    payload: { id: ThreadId },
    success: Schema.Array(RunChange),
    error: WorkspaceError,
  }),
  Rpc.make('GetRunFiles', {
    payload: { id: ThreadId, runId: RunId },
    success: DiffFiles,
    error: WorkspaceError,
  }),
] as const
