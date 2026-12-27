import { ThreadId } from '@harness/contracts/ids'
import { TerminalId, UserTerminal } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const TerminalPanel = Schema.Struct({
  thread: Schema.NullOr(ThreadId),
  terminals: Schema.NullOr(Schema.Array(UserTerminal)),
  failed: Schema.Boolean,
  attempt: Schema.Natural,
  selected: Schema.NullOr(TerminalId),
  opening: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
  closing: Schema.NullOr(TerminalId),
})

export type TerminalPanel = typeof TerminalPanel.Type

export const emptyTerminalPanel: TerminalPanel = {
  thread: null,
  terminals: null,
  failed: false,
  attempt: 0,
  selected: null,
  opening: false,
  error: null,
  closing: null,
}

export const terminalMessages = {
  OpenedTerminals: { id: ThreadId },
  ToggledTerminals: { id: ThreadId },
  ReceivedTerminals: {
    id: ThreadId,
    terminals: Schema.Array(UserTerminal),
    failed: Schema.Boolean,
  },
  RetriedTerminals: {},
  RequestedTerminal: { id: ThreadId },
  SucceededOpenTerminal: { id: ThreadId, terminal: UserTerminal },
  FailedTerminal: { id: ThreadId, reason: WorkspaceError.fields.reason },
  PickedTerminal: { terminal: TerminalId },
  RequestedTerminalClose: { terminal: TerminalId },
  DismissedTerminalClose: {},
  ConfirmedTerminalClose: {},
  RequestedTerminalRestart: { terminal: TerminalId },
}

export const terminalPanelFor = (panel: TerminalPanel, id: ThreadId): TerminalPanel =>
  panel.thread === id ? panel : { ...emptyTerminalPanel, attempt: panel.attempt, thread: id }

export const shownTerminal = ({ terminals, selected }: TerminalPanel) =>
  terminals?.find(({ id }) => id === selected) ?? terminals?.at(-1)

export const terminalName = ({ number }: UserTerminal) => `Terminal ${number}`
