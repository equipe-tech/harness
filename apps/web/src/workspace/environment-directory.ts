import { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { ThreadId } from '@harness/contracts/ids'
import { ProjectChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

const destination = {
  id: Schema.NonEmptyString,
  thread: Schema.optionalKey(ThreadId),
  project: Schema.optionalKey(Schema.NonEmptyString),
  newChat: Schema.optionalKey(Schema.Literal(true)),
}

const EnvironmentEntry = Schema.Struct({
  ...DesktopNodeState.fields,
  id: destination.id,
  name: Schema.String,
  threads: Schema.Array(ThreadSummary),
  projects: Schema.Array(ProjectChoice),
  stale: Schema.Boolean,
})

const repository = { repository: Schema.String }

export const EnvironmentDirectory = Schema.Struct({
  active: destination.id,
  entries: Schema.Array(EnvironmentEntry),
  preparing: Schema.NullOr(
    Schema.Struct({ ...repository, reason: Schema.optionalKey(Schema.String) }),
  ),
})

export type EnvironmentDirectory = typeof EnvironmentDirectory.Type

export const environmentActions = {
  ChangedDestination: {},
  ChoseEnvironment: destination,
  ConnectedEnvironment: { id: destination.id },
  RefreshedEnvironments: {},
  PreparedRepository: repository,
  DismissedPreparation: {},
}

export const environmentMessages = {
  ...environmentActions,
  RefreshedProjects: {},
  ReceivedEnvironments: {
    directory: Schema.NullOr(EnvironmentDirectory),
    parked: Schema.Boolean,
    focused: Schema.Boolean,
  },
}
