import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { WorkspaceError } from './workspace-error.ts'

const instant = Schema.Natural.check(Schema.isLessThanOrEqualTo(8.64e15))

export const ThreadLifecycle = Schema.Struct({
  state: Schema.Literals(['Active', 'Completed', 'Snoozed']),
  revision: Schema.NonEmptyString,
  at: instant,
  reason: Schema.optionalKey(Schema.Literals(['Manual', 'Inactivity', 'Merged'])),
  until: Schema.optionalKey(instant),
  wakeOnResult: Schema.optionalKey(Schema.Boolean),
  interruptedSequence: Schema.optionalKey(Schema.Natural),
  never: Schema.optionalKey(Schema.Boolean),
})

export type ThreadLifecycle = typeof ThreadLifecycle.Type

const snooze = { until: Schema.NullOr(instant), wakeOnResult: Schema.Boolean }

export const LifecycleRequest = Schema.Struct({
  id: ThreadId,
  sequence: Schema.Natural,
  revision: Schema.NullOr(ThreadLifecycle.fields.revision),
  change: Schema.TaggedUnion({
    Complete: {},
    Reopen: { snooze: Schema.optionalKey(Schema.Struct(snooze)) },
    Snooze: snooze,
    Wake: {},
    Automatic: { never: Schema.Boolean },
  }),
})

export type LifecycleRequest = typeof LifecycleRequest.Type

export const CompletionPolicy = Schema.Struct({
  inactivityDays: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))),
  merged: Schema.Boolean,
  suggestClosed: Schema.Boolean,
})

export type CompletionPolicy = typeof CompletionPolicy.Type

const scope = { project: Schema.NullOr(Schema.NonEmptyString) }

export const CompletionSettings = Schema.Struct({
  ...scope,
  policy: Schema.NullOr(CompletionPolicy),
  inherited: CompletionPolicy,
  revision: Schema.NonEmptyString,
})

export type CompletionSettings = typeof CompletionSettings.Type

export const CompletionDraft = Schema.Struct({
  ...scope,
  policy: CompletionSettings.fields.policy,
  revision: CompletionSettings.fields.revision,
})

export type CompletionDraft = typeof CompletionDraft.Type

export const CompletionMatch = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  outcome: Schema.Literals(['Complete', 'Suggest', 'Hold']),
  reason: Schema.String,
})

export type CompletionMatch = typeof CompletionMatch.Type

export const lifecycleRpcs = [
  Rpc.make('ChangeThreadLifecycle', {
    payload: LifecycleRequest,
    success: ThreadLifecycle,
    error: WorkspaceError,
  }),
  Rpc.make('GetCompletionPolicy', {
    payload: scope,
    success: CompletionSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetCompletionPolicy', {
    payload: CompletionDraft,
    success: CompletionSettings,
    error: WorkspaceError,
  }),
  Rpc.make('PreviewCompletion', {
    payload: CompletionDraft,
    success: Schema.Array(CompletionMatch),
    error: WorkspaceError,
  }),
] as const
