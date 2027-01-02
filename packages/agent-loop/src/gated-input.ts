import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import type { AttachmentStore } from './attachment-store.ts'
import { commitQueueChange } from './queue-changes.ts'
import type { QueueRequest } from './queue-changes.ts'
import { interruptResponse, takesInput } from './thread-control.ts'
import type { ThreadControl } from './thread-control.ts'
import { commitThreadInput } from './thread-input.ts'
import type { ThreadSubmission } from './thread-input.ts'
import { projectPendingQuestion } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

const interrupted = (control: ThreadControl, interrupt: boolean) =>
  interrupt ? interruptResponse(control) : Effect.void

export const makeGatedInput = (
  store: ThreadStore['Service'],
  imageInput: boolean,
  attachments: AttachmentStore['Service'] | undefined,
) => {
  const commit = (control: ThreadControl, threadId: ThreadId, submission: ThreadSubmission) =>
    commitThreadInput(store, threadId, submission, imageInput, attachments).pipe(
      Effect.tap(({ interrupt }) => interrupted(control, interrupt)),
      Effect.map(({ inputId }) => inputId),
    )

  const steer = Effect.fnUntraced(function* (
    control: ThreadControl,
    threadId: ThreadId,
    submission: ThreadSubmission,
  ) {
    const asks =
      submission.delivery === 'Interrupt' &&
      projectPendingQuestion(yield* store.read(threadId)) !== undefined

    return takesInput(control) && !asks
      ? Option.some(yield* commit(control, threadId, submission))
      : Option.none()
  })

  const changeQueue = (control: ThreadControl, threadId: ThreadId, request: QueueRequest) =>
    commitQueueChange(store, threadId, request, attachments).pipe(
      Effect.tap(({ interrupt }) => interrupted(control, interrupt)),
      Effect.map(({ outcome, interrupt }) => ({
        outcome,
        starts: interrupt && !takesInput(control),
      })),
    )

  return { commit, steer, changeQueue }
}
