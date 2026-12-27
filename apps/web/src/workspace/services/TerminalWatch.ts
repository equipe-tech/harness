import type { ThreadId } from '@harness/contracts/ids'
import type { TerminalFrame, TerminalTarget, UserTerminal } from '@harness/contracts/user-terminal'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'
import type { Effect, Stream } from 'effect'

export class TerminalWatch extends Context.Service<
  TerminalWatch,
  {
    readonly list: (id: ThreadId) => Stream.Stream<ReadonlyArray<UserTerminal>, WorkspaceError>
    readonly screen: (
      target: TerminalTarget,
      interrupted: Effect.Effect<unknown>,
    ) => Stream.Stream<TerminalFrame, WorkspaceError>
  }
>()('web/TerminalWatch') {}
