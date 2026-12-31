import { RunId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const Stop = Schema.Struct({
  runId: Schema.NullOr(RunId),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export const idleStop = { runId: null, sending: false, error: null }

export const stopBlocksRun = (stop: typeof Stop.Type, runId: RunId | undefined) =>
  stop.sending || (stop.error === null && stop.runId === runId)
