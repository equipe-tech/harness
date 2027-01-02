import type { InputRejection } from '@harness/agent-loop/thread-input'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { attachmentRejection } from './thread-attachments.ts'

export const invalidInput = () => Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))

export const rejectInput = <A, R>(
  submission: Effect.Effect<A, ThreadStoreError | InputRejection, R>,
) =>
  submission.pipe(
    Effect.catchTags({
      InputIdConflict: invalidInput,
      AnswerRejected: invalidInput,
      InvalidMentions: invalidInput,
      ContinuationRejected: invalidInput,
      DeferredInputRefused: ({ reason }) =>
        reason === 'DeliveryChanged'
          ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
          : invalidInput(),
      AttachmentError: (error) => Effect.fail(attachmentRejection(error)),
    }),
  )
