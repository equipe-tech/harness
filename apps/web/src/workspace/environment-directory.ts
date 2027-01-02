import { DesktopNodeState } from '@harness/contracts/desktop-nodes'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { ProjectChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { environmentPlace, SendIssue } from './send-issue.ts'

const destination = { id: Schema.NonEmptyString, ...environmentPlace }

const sendIssues = Schema.Array(SendIssue)

const EnvironmentEntry = Schema.Struct({
  ...DesktopNodeState.fields,
  id: destination.id,
  name: Schema.String,
  threads: Schema.Array(ThreadSummary),
  projects: Schema.Array(ProjectChoice),
  stale: Schema.Boolean,
  revoked: Schema.optionalKey(Schema.Literal(true)),
  sends: Schema.optionalKey(sendIssues),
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

export const attentionEvents = {
  ReportedSends: { sends: sendIssues },
  RelayedAlert: { key: Schema.String, action: Schema.Literals(['Open', 'Dismiss']) },
}

export const environmentMessages = {
  ...environmentActions,
  ObservedSends: { issues: sendIssues },
  ConfirmedStart: { inputId: InputId, thread: ThreadId },
  RefreshedProjects: {},
  ReceivedEnvironments: {
    directory: Schema.NullOr(EnvironmentDirectory),
    parked: Schema.Boolean,
    focused: Schema.Boolean,
  },
}
