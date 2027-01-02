import { Schema, Struct } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { PullRequestTarget } from './pull-request.ts'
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
  watch: Schema.optionalKey(Schema.Literal(true)),
  pullRequest: Schema.optionalKey(PullRequestTarget),
})

export type CommandSummary = typeof CommandSummary.Type

export const BackgroundCommand = Schema.Struct({
  ...Struct.omit(CommandSummary.fields, ['pullRequest']),
  command: Schema.NonEmptyString,
  diagnostic: Schema.optionalKey(Schema.String),
  lastLine: Schema.String,
})

export type BackgroundCommand = typeof BackgroundCommand.Type

export const BackgroundLog = Schema.Struct({ output: Schema.String, truncated: Schema.Boolean })

export type BackgroundLog = typeof BackgroundLog.Type

export const CommandLog = Schema.Struct({
  ...BackgroundLog.fields,
  command: Schema.optionalKey(BackgroundCommand.fields.command),
  diagnostic: BackgroundCommand.fields.diagnostic,
  finished: Schema.optionalKey(Schema.Literal(true)),
  lastOutputAt: Schema.optionalKey(Schema.Natural),
})

export type CommandLog = typeof CommandLog.Type

export const WatchBackgroundCommands = Rpc.make('WatchBackgroundCommands', {
  payload: { id: ThreadId },
  success: Schema.Array(CommandSummary),
  error: WorkspaceError,
  stream: true,
})

export const RunningCommands = Schema.Array(
  Schema.Struct({ thread: ThreadId, running: Schema.Int.check(Schema.isGreaterThan(0)) }),
)

export type RunningCommands = typeof RunningCommands.Type

const WatchRunningCommands = Rpc.make('WatchRunningCommands', {
  payload: { threads: Schema.Array(ThreadId) },
  success: RunningCommands,
  error: WorkspaceError,
  stream: true,
})

export const WatchBackgroundLog = Rpc.make('WatchBackgroundLog', {
  payload: { id: ThreadId, commandId },
  success: CommandLog,
  error: WorkspaceError,
  stream: true,
})

export const backgroundLiveRpcs = [
  WatchBackgroundCommands,
  WatchBackgroundLog,
  WatchRunningCommands,
]

export const DeleteBackgroundCommand = Rpc.make('DeleteBackgroundCommand', {
  payload: { id: ThreadId, commandId, startedAt: Schema.Natural },
  error: WorkspaceError,
})
