import type {
  AgentSession,
  AgentSessionProject,
  AgentSessionProjects,
  AgentSessions,
} from '@harness/contracts/agent-session'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'

type Reason = WorkspaceError['reason']

export type SessionQueries = {
  readonly projects: AsyncResult.AsyncResult<AgentSessionProjects, WorkspaceError>
  readonly sessions: AsyncResult.AsyncResult<AgentSessions, WorkspaceError>
}

export const sessionKey = ({ provider, session }: Pick<AgentSession, 'provider' | 'session'>) =>
  `${provider}:${session}`

export const sessionProjects = ({ projects }: Pick<SessionQueries, 'projects'>) =>
  AsyncResult.isSuccess(projects) ? projects.value.projects : []

export const chosenProject = (
  chosen: string | null,
  queries: Pick<SessionQueries, 'projects'>,
): AgentSessionProject | undefined => {
  const projects = sessionProjects(queries)

  return projects.find(({ path }) => path === chosen) ?? projects[0]
}

export const listedSessions = ({ sessions }: Pick<SessionQueries, 'sessions'>) =>
  AsyncResult.isSuccess(sessions) ? sessions.value.sessions : []

export const chosenSession = (chosen: string | null, queries: Pick<SessionQueries, 'sessions'>) => {
  const sessions = listedSessions(queries)

  return sessions.find((session) => sessionKey(session) === chosen) ?? sessions[0]
}

export const projectOptions = (projects: ReadonlyArray<AgentSessionProject>) =>
  projects.map(({ path, name, shown }) => ({
    value: path,
    label: projects.some((other) => other.path !== path && other.name === name) ? shown : name,
  }))

const readFailure = (reason: Reason) =>
  reason === 'ServerOutdated'
    ? 'The Harness server is older than this page. Update it, then try again.'
    : 'Could not read the saved sessions. Try again.'

const failureOf = <A>(result: AsyncResult.AsyncResult<A, WorkspaceError>) =>
  AsyncResult.isFailure(result) && !result.waiting
    ? Option.match(AsyncResult.error(result), {
        onNone: (): Reason => 'Unavailable',
        onSome: ({ reason }) => reason,
      })
    : undefined

export const listStatus = (queries: SessionQueries) => {
  const failure = failureOf(queries.projects) ?? failureOf(queries.sessions)

  if (failure !== undefined) {
    return { text: readFailure(failure), alert: true }
  }

  if (AsyncResult.isSuccess(queries.projects) && queries.projects.value.projects.length === 0) {
    return { text: 'No Claude Code or Codex sessions on this machine.', alert: false }
  }

  return AsyncResult.isSuccess(queries.sessions) && !queries.sessions.waiting
    ? { text: 'No sessions in the last 30 days.', alert: false }
    : { text: 'Looking for sessions…', alert: false }
}

const counted = (count: number, one: string, many: string) =>
  count === 1 ? `1 ${one}` : `${count} ${many}`

export const importNote = (session: AgentSession | undefined, queries: SessionQueries) => {
  if (session !== undefined && session.omitted > 0) {
    return `Keeps the first message and the latest ones. ${counted(session.omitted, 'message stays', 'messages stay')} only in the original session.`
  }

  const skipped = AsyncResult.isSuccess(queries.sessions) ? queries.sessions.value.skipped : 0

  return skipped > 0 ? `${counted(skipped, 'session', 'sessions')} could not be read.` : ''
}

const importFailures: Partial<Record<Reason, string>> = {
  NotFound: 'This session is no longer on this machine.',
  InvalidSettings: 'No model is available for this session. Check your providers.',
  ReadOnly: 'This workspace is read-only.',
  ServerOutdated: readFailure('ServerOutdated'),
  Unauthorized: 'Unlock Harness again to import a session.',
}

export const importFailureText = (reason: Reason) =>
  importFailures[reason] ?? 'Could not import this session. Try again.'
