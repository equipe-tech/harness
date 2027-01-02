import { RunId, ThreadId } from '@harness/contracts/ids'
import { DiffFiles } from '@harness/contracts/pull-request-detail'
import { RunChange } from '@harness/contracts/run-changes'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Query } from 'effect/ui'

import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetRunChanges extends Query.Service<GetRunChanges>()('workspace/GetRunChanges', {
  args: { id: ThreadId, revision: Schema.Natural },
  success: Schema.Array(RunChange),
  error: WorkspaceError,
  staleTime: 'Infinity',
  idleTimeToLive: '1 minute',
}) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) =>
        ({ id }) =>
          client.GetRunChanges({ id }),
    ),
  )
}

export class GetRunFiles extends Query.Service<GetRunFiles>()('workspace/GetRunFiles', {
  args: { id: ThreadId, runId: RunId },
  success: DiffFiles,
  error: WorkspaceError,
  staleTime: 0,
  idleTimeToLive: '1 minute',
}) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) =>
        ({ id, runId }) =>
          client.GetRunFiles({ id, runId }),
    ),
  )
}
