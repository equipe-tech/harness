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

export const ThreadRules = Schema.Struct({
  inactivityDays: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))),
  merged: Schema.Boolean,
  coordination: Schema.Boolean,
})

export type ThreadRules = typeof ThreadRules.Type

const { inactivityDays, merged, coordination } = ThreadRules.fields

export const ThreadRuleChange = Schema.Union([
  Schema.Struct({ field: Schema.Literal('inactivityDays'), value: inactivityDays }),
  Schema.Struct({ field: Schema.Literal('merged'), value: merged }),
  Schema.Struct({ field: Schema.Literal('coordination'), value: coordination }),
])

export type ThreadRuleChange = typeof ThreadRuleChange.Type

export const lifecycleRpcs = [
  Rpc.make('ChangeThreadLifecycle', {
    payload: LifecycleRequest,
    success: ThreadLifecycle,
    error: WorkspaceError,
  }),
  Rpc.make('GetThreadRules', { success: ThreadRules, error: WorkspaceError }),
  Rpc.make('UpdateThreadRule', {
    payload: { change: ThreadRuleChange },
    success: ThreadRules,
    error: WorkspaceError,
  }),
] as const
