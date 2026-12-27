import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

export const terminalInputLimit = 8192

const cells = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))

export const TerminalSize = Schema.Struct({ cols: cells, rows: cells })

export type TerminalSize = typeof TerminalSize.Type

export const TerminalId = Schema.NonEmptyString.check(Schema.isMaxLength(64))

export type TerminalId = typeof TerminalId.Type

export const UserTerminal = Schema.Struct({
  id: TerminalId,
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  status: Schema.Literals(['Running', 'Exited']),
  exitCode: Schema.optionalKey(Schema.Int),
})

export type UserTerminal = typeof UserTerminal.Type

export const TerminalFrame = Schema.Struct({
  _tag: Schema.Literals(['Snapshot', 'Output']),
  run: Schema.Natural,
  output: Schema.String,
})

export type TerminalFrame = typeof TerminalFrame.Type

export const TerminalTarget = Schema.Struct({ id: ThreadId, terminal: TerminalId })

export type TerminalTarget = typeof TerminalTarget.Type

export const terminalRpcs = [
  Rpc.make('OpenTerminal', {
    payload: { id: ThreadId, onlyFirst: Schema.optionalKey(Schema.Literal(true)) },
    success: UserTerminal,
    error: WorkspaceError,
  }),
  Rpc.make('WriteTerminal', {
    payload: {
      ...TerminalTarget.fields,
      run: TerminalFrame.fields.run,
      data: Schema.NonEmptyString.check(Schema.isMaxLength(terminalInputLimit)),
    },
    error: WorkspaceError,
  }),
  Rpc.make('ResizeTerminal', {
    payload: { ...TerminalTarget.fields, ...TerminalSize.fields },
    error: WorkspaceError,
  }),
  Rpc.make('RestartTerminal', { payload: TerminalTarget.fields, error: WorkspaceError }),
  Rpc.make('CloseTerminal', { payload: TerminalTarget.fields, error: WorkspaceError }),
] as const

export const terminalLiveRpcs = [
  Rpc.make('WatchTerminals', {
    payload: { id: ThreadId },
    success: Schema.Array(UserTerminal),
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('WatchTerminal', {
    payload: TerminalTarget.fields,
    success: TerminalFrame,
    error: WorkspaceError,
    stream: true,
  }),
] as const
