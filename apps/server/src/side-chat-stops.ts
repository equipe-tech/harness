import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import type { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'

export const ensureNoOpenRun = (catalog: ThreadCatalog['Service'], id: ThreadId) =>
  catalog
    .ensureSettingsEditable(id)
    .pipe(
      Effect.mapError((error) =>
        error._tag === 'ThreadSettingsOpenRun'
          ? new WorkspaceError({ reason: 'OpenRun' })
          : unavailable(),
      ),
    )

export const stopSideChats = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  execution: ThreadExecution['Service'],
  parent: ThreadId,
) {
  const chats = yield* catalog.sideChats.list(parent).pipe(Effect.mapError(unavailable))

  if (chats.length === 0) {
    return
  }

  yield* ensureNoOpenRun(catalog, parent)

  yield* Effect.forEach(chats, ({ id }) => execution.stop(id), {
    concurrency: 'unbounded',
    discard: true,
  })
})
