import type { DecisionScope, ProjectDecisions } from '@harness/contracts/project-decisions'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context } from 'effect'
import type { Stream } from 'effect'

export class DecisionWatch extends Context.Service<
  DecisionWatch,
  (scope: DecisionScope) => Stream.Stream<ProjectDecisions, WorkspaceError>
>()('web/DecisionWatch') {}
