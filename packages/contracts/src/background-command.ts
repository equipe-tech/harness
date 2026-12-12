import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

export const BackgroundCompletion = Schema.Literals(['silent', 'notify', 'resume'])

const commandId = Schema.Int.check(Schema.isGreaterThan(0))

export const CommandSummary = Schema.Struct({
  id: commandId,
  name: Schema.NonEmptyString,
  completion: BackgroundCompletion,
  status: Schema.Literals(['running', 'stopping', 'completed', 'error', 'stopped']),
  startedAt: Schema.Natural,
  finishedAt: Schema.optionalKey(Schema.Natural),
  exitCode: Schema.optionalKey(Schema.Int),
})

export type CommandSummary = typeof CommandSummary.Type

export const BackgroundCommand = Schema.Struct({
  ...CommandSummary.fields,
  command: Schema.NonEmptyString,
  diagnostic: Schema.optionalKey(Schema.String),
  lastLine: Schema.String,
})

export type BackgroundCommand = typeof BackgroundCommand.Type

export const BackgroundLog = Schema.Struct({ output: Schema.String, truncated: Schema.Boolean })

export type BackgroundLog = typeof BackgroundLog.Type

export const WatchBackgroundCommands = Rpc.make('WatchBackgroundCommands', {
  payload: { id: ThreadId },
  success: Schema.Array(CommandSummary),
  error: WorkspaceError,
  stream: true,
})

export const WatchBackgroundLog = Rpc.make('WatchBackgroundLog', {
  payload: { id: ThreadId, commandId },
  success: BackgroundLog,
  error: WorkspaceError,
  stream: true,
})

export const StopBackgroundCommands = Rpc.make('StopBackgroundCommands', {
  payload: { id: ThreadId, commandIds: Schema.Array(commandId).check(Schema.isMaxLength(8)) },
  error: WorkspaceError,
})

export const DeleteBackgroundCommand = Rpc.make('DeleteBackgroundCommand', {
  payload: { id: ThreadId, commandId, startedAt: Schema.Natural },
  error: WorkspaceError,
})
