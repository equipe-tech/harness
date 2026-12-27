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
  arriving: Schema.NullOr(TerminalId),
  opening: Schema.NullOr(Schema.Literals(['Select', 'Keep'])),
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
  arriving: null,
  opening: null,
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
  FailedOpenTerminal: { id: ThreadId, reason: WorkspaceError.fields.reason },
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

const listedIn = (terminals: ReadonlyArray<UserTerminal>, id: TerminalId | null) =>
  terminals.some((terminal) => terminal.id === id) ? id : null

export const withTerminals = (
  panel: TerminalPanel,
  terminals: ReadonlyArray<UserTerminal>,
): TerminalPanel => {
  const arrived = listedIn(terminals, panel.arriving)

  return {
    ...panel,
    terminals,
    failed: false,
    selected: arrived ?? listedIn(terminals, panel.selected) ?? terminals.at(-1)?.id ?? null,
    arriving: arrived === null ? panel.arriving : null,
    closing: listedIn(terminals, panel.closing),
  }
}

export const withOpened = (panel: TerminalPanel, { id }: UserTerminal): TerminalPanel => {
  const opened = { ...panel, opening: null }

  if (panel.opening !== 'Select') {
    return opened
  }

  return listedIn(panel.terminals ?? [], id) === null
    ? { ...opened, arriving: id }
    : { ...opened, selected: id }
}

export const withPicked = (panel: TerminalPanel, terminal: TerminalId): TerminalPanel => ({
  ...panel,
  selected: terminal,
  arriving: null,
  opening: panel.opening === null ? null : 'Keep',
  error: null,
})

export const closingTerminal = ({ terminals, closing }: TerminalPanel) =>
  terminals?.find(({ id }) => id === closing)

export const terminalName = ({ number }: UserTerminal) => `Terminal ${number}`
