import type { ThreadId } from '@harness/contracts/ids'
import type { TerminalSize, TerminalTarget } from '@harness/contracts/user-terminal'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Stream } from 'effect'
import type { Effect } from 'effect'

import type { UserTerminals } from './user-terminals.ts'
import { readOnly } from './workspace-unavailable.ts'

export const terminalHandlers = (terminals: UserTerminals | undefined) => {
  const use = <A>(run: (live: UserTerminals) => Effect.Effect<A, WorkspaceError>) =>
    terminals ? run(terminals) : readOnly()

  return {
    OpenTerminal: ({ id, onlyFirst }: { readonly id: ThreadId; readonly onlyFirst?: true }) =>
      use((live) => live.open(id, onlyFirst)),
    WriteTerminal: ({
      data,
      run,
      ...target
    }: TerminalTarget & { readonly data: string; readonly run: number }) =>
      use((live) => live.write(target, run, data)),
    ResizeTerminal: ({ cols, rows, ...target }: TerminalTarget & TerminalSize) =>
      use((live) => live.resize(target, { cols, rows })),
    RestartTerminal: (target: TerminalTarget) => use((live) => live.restart(target)),
    CloseTerminal: (target: TerminalTarget) => use((live) => live.close(target)),
  }
}

export const terminalWatches = (terminals: UserTerminals | undefined) => ({
  WatchTerminals: ({ id }: { readonly id: ThreadId }) =>
    terminals ? terminals.watchList(id) : Stream.make([]),
  WatchTerminal: (target: TerminalTarget) =>
    terminals ? terminals.watch(target) : Stream.fromEffect(readOnly()),
})
