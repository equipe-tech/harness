import { Schema } from 'effect'

import { AttachmentRejection } from './input-attachment.ts'

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()('WorkspaceError', {
  reason: Schema.Literals([
    'Unavailable',
    'NotFound',
    'Unauthorized',
    'Busy',
    'RunChanged',
    'InvalidSettings',
    'InvalidAccount',
    'InvalidInput',
    ...AttachmentRejection.literals,
    'ReadOnly',
    'UncommittedChanges',
    'BranchNameConflict',
    'WorkerThread',
    'Archived',
    'OpenRun',
    'DeletionChanged',
  ]),
}) {}
