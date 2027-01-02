import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ThreadId } from './ids.ts'
import { FolderPath } from './project-folders.ts'
import { ProviderName } from './provider-account.ts'
import { WorkspaceError } from './workspace-error.ts'

const AgentSessionProject = Schema.Struct({
  path: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  shown: Schema.NonEmptyString,
  providers: Schema.Array(ProviderName),
  sessions: Schema.Natural,
  lastActiveAt: Schema.Natural,
})

export type AgentSessionProject = typeof AgentSessionProject.Type

export const AgentSessionProjects = Schema.Struct({
  projects: Schema.Array(AgentSessionProject),
  scannedAt: Schema.Natural,
  truncated: Schema.Boolean,
})

export type AgentSessionProjects = typeof AgentSessionProjects.Type

const AgentSession = Schema.Struct({
  provider: ProviderName,
  session: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  messages: Schema.Natural,
  omitted: Schema.Natural,
  lastActiveAt: Schema.Natural,
  branch: Schema.NullOr(Schema.String),
  imported: Schema.Boolean,
})

export type AgentSession = typeof AgentSession.Type

export const AgentSessions = Schema.Struct({
  sessions: Schema.Array(AgentSession),
  skipped: Schema.Natural,
  scannedAt: Schema.Natural,
})

export type AgentSessions = typeof AgentSessions.Type

export const ImportAgentSession = Schema.Struct({
  project: FolderPath,
  provider: ProviderName,
  session: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
})

export type ImportAgentSession = typeof ImportAgentSession.Type

export const ImportedAgentSession = Schema.Struct({
  id: ThreadId,
  outcome: Schema.Literals(['Created', 'Updated', 'Unchanged']),
})

export type ImportedAgentSession = typeof ImportedAgentSession.Type

export const agentSessionRpcs = [
  Rpc.make('ListAgentSessionProjects', { success: AgentSessionProjects, error: WorkspaceError }),
  Rpc.make('ListAgentSessions', {
    payload: { project: FolderPath },
    success: AgentSessions,
    error: WorkspaceError,
  }),
  Rpc.make('ImportAgentSession', {
    payload: ImportAgentSession.fields,
    success: ImportedAgentSession,
    error: WorkspaceError,
  }),
] as const
