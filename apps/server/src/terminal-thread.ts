import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { SavedThread } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

const refusal = (thread: SavedThread | undefined) => {
  if (thread === undefined) {
    return 'NotFound'
  }

  if (thread.coordinator !== null) {
    return 'WorkerThread'
  }

  return thread.archivedAt === null ? undefined : 'Archived'
}

export const terminalThread = (id: ThreadId) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const found = yield* catalog.find(id).pipe(Effect.mapError(unavailable))
    const reason = refusal(Option.getOrUndefined(found))

    if (reason !== undefined) {
      return yield* new WorkspaceError({ reason })
    }

    return Option.getOrThrow(found)
  })
