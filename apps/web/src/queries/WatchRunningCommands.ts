import { RunningCommands } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { BackgroundWatch } from '../workspace/services/BackgroundWatch.ts'

export class WatchRunningCommands extends Query.StreamService<WatchRunningCommands>()(
  'workspace/WatchRunningCommands',
  {
    args: { threads: Schema.Array(ThreadId) },
    success: RunningCommands,
    error: WorkspaceError,
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      BackgroundWatch,
      (watch) =>
        ({ threads }) =>
          watch.running(threads),
    ),
  )
}
