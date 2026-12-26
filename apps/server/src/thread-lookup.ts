import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Option } from 'effect'

export type ThreadLookup = (
  id: ThreadId,
) => Effect.Effect<Option.Option<SavedThread>, WorkspaceError>

export const residentThread =
  (catalog: ThreadCatalog['Service']): ThreadLookup =>
  (id) =>
    catalog.read(id).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })))
