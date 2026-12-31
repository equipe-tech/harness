import type { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { catalogThread } from './project-folders.ts'
import { clientInputRejection } from './thread-attempt.ts'

export const terminalThread = (id: ThreadId) =>
  Effect.gen(function* () {
    const thread = yield* catalogThread(yield* ThreadCatalog, id)
    const rejection = clientInputRejection(Option.some(thread))

    if (rejection !== undefined) {
      return yield* rejection
    }

    return thread
  })
