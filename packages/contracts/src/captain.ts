import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { InputId, RunId, ThreadId } from './ids.ts'
import { CreateThread, inputContent } from './thread-input.ts'
import { WorkspaceError } from './workspace-error.ts'

export const CaptainRole = Schema.Literals(['Appointed', 'Former'])

export type CaptainRole = typeof CaptainRole.Type

export const standingOrdersLimit = 8000

export const AppointCaptain = Schema.Struct({
  inputId: CreateThread.fields.inputId,
  text: CreateThread.fields.text,
  attachmentIds: CreateThread.fields.attachmentIds,
  mentions: CreateThread.fields.mentions,
  project: CreateThread.fields.project,
  model: CreateThread.fields.model,
  thinking: CreateThread.fields.thinking,
  speed: CreateThread.fields.speed,
  account: CreateThread.fields.account,
  replaces: Schema.optionalKey(ThreadId),
}).check(inputContent)

export type AppointCaptain = typeof AppointCaptain.Type

const WatchId = Schema.Int.check(Schema.isGreaterThan(0))

export const CaptainWork = Schema.TaggedUnion({
  Run: { runId: RunId, state: Schema.Literals(['Running', 'Paused', 'Asking']) },
  Input: { inputId: InputId, text: Schema.String },
  Request: {
    request: InputId,
    target: ThreadId,
    title: Schema.NonEmptyString,
    state: Schema.Literals(['Open', 'Cancelling', 'Answered']),
  },
  Watch: { id: WatchId, name: Schema.NonEmptyString, state: Schema.Literals(['Open', 'Ended']) },
})

export type CaptainWork = typeof CaptainWork.Type

export const CaptainWorkTarget = Schema.TaggedUnion({
  Run: { runId: RunId },
  Input: { inputId: InputId },
  Request: { request: InputId, state: Schema.Literals(['Open', 'Answered']) },
  Watch: { id: WatchId, state: Schema.Literals(['Open', 'Ended']) },
})

export type CaptainWorkTarget = typeof CaptainWorkTarget.Type

export const StandingOrders = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(standingOrdersLimit)),
  revision: Schema.Natural,
})

export type StandingOrders = typeof StandingOrders.Type

const ProjectPath = CreateThread.fields.project

export const captainRpcs = [
  Rpc.make('AppointCaptain', {
    payload: AppointCaptain,
    success: ThreadId,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('GetCaptainWork', {
    payload: { id: ThreadId },
    success: Schema.Array(CaptainWork),
    error: WorkspaceError,
  }),
  Rpc.make('EndCaptainWork', {
    payload: { id: ThreadId, work: CaptainWorkTarget },
    success: Schema.Array(CaptainWork),
    error: WorkspaceError,
  }),
  Rpc.make('GetStandingOrders', {
    payload: { project: ProjectPath },
    success: StandingOrders,
    error: WorkspaceError,
  }),
  Rpc.make('SaveStandingOrders', {
    payload: { project: ProjectPath, ...StandingOrders.fields },
    success: StandingOrders,
    error: WorkspaceError,
  }),
] as const
