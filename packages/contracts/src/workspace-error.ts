import { Schema } from 'effect'

import { AttachmentRejection } from './input-attachment.ts'
import { CheckoutFailure } from './workspace-repair.ts'

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()('WorkspaceError', {
  reason: Schema.Literals([
    'Unavailable',
    'NotFound',
    'Unauthorized',
    'EnvironmentMismatch',
    'Busy',
    'InvalidSettings',
    ...CheckoutFailure.literals,
    'InvalidAccount',
    'InvalidInput',
    'AmbiguousProject',
    'OriginMismatch',
    ...AttachmentRejection.literals,
    'ReadOnly',
    'UncommittedChanges',
    'BranchNameConflict',
    'RemoteMissing',
    'WorkerThread',
    'Archived',
    'OpenRun',
    'InheritorOpenRun',
    'DeletionChanged',
    'ServerOutdated',
  ]),
}) {}
