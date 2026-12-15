import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Stream } from 'effect'

import { pace, watchChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { WorkspaceReader } from './workspace.ts'

export const makeWorkspaceWatch = (
  reader: Pick<WorkspaceReader['Service'], 'readWorkspace'>,
  changes: ThreadChanges,
) =>
  Stream.suspend(() => {
    let sent: Workspace | undefined
    let previousSnapshot: Workspace | undefined
    let previousArchiveRevision = 0

    const unread = (id: ThreadId) =>
      sent === undefined || sent.threads.some((row) => row.id === id && row.status === 'Done')

    return watchChanges(changes.subscribeWorkspace(unread), '5 seconds', (inbox, clock) => {
      const reads = pace(clock, 250_000_000n)
      let bypasses = 0

      const take = inbox.takeAfter((pending) =>
        bypasses < 2 && (pending.has('Interactive') || pending.has('Read'))
          ? 0n
          : reads.remaining(),
      )

      return Effect.gen(function* (): Effect.fn.Return<Workspace | undefined, WorkspaceError> {
        if (sent?.preview) {
          return yield* Effect.never
        }

        if (sent !== undefined) {
          yield* take

          bypasses = reads.remaining() > 0n ? bypasses + 1 : 0
        }

        const previous = sent

        sent = undefined

        reads.mark()

        const archiveRevision = changes.archiveRevision()
        const snapshot = yield* reader.readWorkspace()

        if (
          previous !== undefined &&
          snapshot === previousSnapshot &&
          archiveRevision === previousArchiveRevision
        ) {
          sent = previous

          return
        }

        previousSnapshot = snapshot

        previousArchiveRevision = archiveRevision

        sent = archiveRevision === 0 ? snapshot : { ...snapshot, archiveRevision }

        if (!Equal.equals(previous, sent)) {
          return sent
        }
      })
    })
  }).pipe(Stream.share({ capacity: 1, strategy: 'sliding', replay: 1 }))
