import type {
  CommandLog,
  CommandSummary,
  RunningCommands,
} from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'
import type { Stream } from 'effect'

export class BackgroundWatch extends Context.Service<
  BackgroundWatch,
  {
    readonly commands: (
      id: ThreadId,
    ) => Stream.Stream<ReadonlyArray<CommandSummary>, WorkspaceError>
    readonly running: (
      threads: ReadonlyArray<ThreadId>,
    ) => Stream.Stream<RunningCommands, WorkspaceError>
    readonly log: (id: ThreadId, commandId: number) => Stream.Stream<CommandLog, WorkspaceError>
  }
>()('web/BackgroundWatch') {}
