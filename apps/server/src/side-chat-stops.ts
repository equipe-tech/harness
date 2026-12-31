import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { ensureCaptainIdle } from './captain-access.ts'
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

  if (chats.length > 0) {
    yield* ensureCaptainIdle(catalog, parent)

    yield* ensureNoOpenRun(catalog, parent)
  }

  const stopAttached = (id: ThreadId) =>
    catalog.find(id).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((found) =>
        Option.isSome(found) && found.value.sideChat !== null && found.value.coordinator === parent
          ? execution.stop(id)
          : Effect.void,
      ),
    )

  yield* Effect.forEach(chats, ({ id }) => execution.inTurn(id, stopAttached(id)), {
    concurrency: 'unbounded',
    discard: true,
  })

  return new Set(chats.map(({ id }) => id))
})
