import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Stream } from 'effect'

import { pace, watchChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { WorkspaceReader } from './workspace.ts'

export const makeWorkspaceWatch = (
  reader: Pick<WorkspaceReader['Service'], 'readWorkspace'>,
  changes: ThreadChanges,
) =>
  watchChanges(changes.subscribeWorkspace(), '5 seconds', (take, clock) => {
    const reads = pace(clock, 250_000_000n)
    let sent: Workspace | undefined

    return Effect.gen(function* (): Effect.fn.Return<Workspace | undefined, WorkspaceError> {
      if (sent?.preview) {
        return yield* Effect.never
      }

      if (sent !== undefined) {
        yield* reads.wait

        const pending = yield* take

        if (!pending.has('Durable')) {
          return
        }
      }

      reads.mark()

      const archiveRevision = changes.archiveRevision()
      const snapshot = yield* reader.readWorkspace()
      const workspace = archiveRevision === 0 ? snapshot : { ...snapshot, archiveRevision }

      if (!Equal.equals(sent, workspace)) {
        sent = workspace

        return workspace
      }
    })
  }).pipe(Stream.share({ capacity: 1, strategy: 'sliding', replay: 1 }))
