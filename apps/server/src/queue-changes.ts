import type { QueueChanged, QueueRequest } from '@harness/agent-loop/queue-changes'
import type { ThreadId } from '@harness/contracts/ids'
import type { ChangeQueuedMessage } from '@harness/contracts/message-queue'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option } from 'effect'
import type { FileSystem } from 'effect'

import { clientInputRejection } from './thread-attempt.ts'
import { inputMentions } from './thread-input-delivery.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { released } from './thread-stop.ts'

export const sendsQueuedMessage = ({ change }: ChangeQueuedMessage) =>
  change._tag === 'Send' || (change._tag === 'Edit' && change.send === true)

export const makeQueueChanges = (options: {
  readonly fs: FileSystem.FileSystem
  readonly home: string
  readonly stored: ThreadLookup
  readonly changeQueue: (
    id: ThreadId,
    request: QueueRequest,
  ) => Effect.Effect<QueueChanged, WorkspaceError>
  readonly holds: (id: ThreadId) => Effect.Effect<boolean, WorkspaceError>
  readonly resume: (id: ThreadId) => Effect.Effect<void>
}) =>
  Effect.fnUntraced(function* ({ id, change, ...target }: ChangeQueuedMessage) {
    const thread = yield* options.stored(id)

    if (Option.isNone(thread)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const rejected = clientInputRejection(thread)

    if (rejected) {
      return yield* rejected
    }

    const request: QueueRequest = {
      ...target,
      change:
        change._tag === 'Edit'
          ? {
              ...change,
              mentions: yield* inputMentions(
                options.fs,
                options.home,
                thread.value,
                change,
                undefined,
              ),
            }
          : change,
    }

    const { outcome, starts } = yield* options
      .changeQueue(id, request)
      .pipe(Effect.retry({ ...released, while: ({ reason }) => reason === 'Busy' }))

    if (starts && !(yield* options.holds(id))) {
      yield* options.resume(id)
    }

    return outcome
  })
