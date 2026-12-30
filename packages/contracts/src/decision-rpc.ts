import { Rpc } from 'effect/rpc'

import { ObserverReport, ObserverRequest } from './observer-report.ts'
import {
  DecisionScope,
  DecisionUpdate,
  ObserverSettings,
  ProjectDecisions,
} from './project-decisions.ts'
import { WorkspaceError } from './workspace-error.ts'

const read = { payload: DecisionScope, success: ProjectDecisions, error: WorkspaceError }

export const decisionRpcs = [
  Rpc.make('GetObserverSettings', { success: ObserverSettings, error: WorkspaceError }),
  Rpc.make('UpdateObserverSettings', {
    payload: ObserverSettings,
    success: ObserverSettings,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('GetObserverReport', {
    payload: ObserverRequest,
    success: ObserverReport,
    error: WorkspaceError,
  }),
  Rpc.make('GetProjectDecisions', read),
  Rpc.make('UpdateProjectDecisions', { ...read, payload: DecisionUpdate }).annotate(
    Rpc.ParseOptions,
    { onExcessProperty: 'error' },
  ),
] as const

export const WatchProjectDecisions = Rpc.make('WatchProjectDecisions', { ...read, stream: true })
