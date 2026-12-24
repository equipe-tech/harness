import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Stream } from 'effect'

import { pace, watchChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { makeWorkspaceBases } from './workspace-bases.ts'
import type { WorkspaceReader } from './workspace.ts'

type Reader = Pick<WorkspaceReader['Service'], 'readWorkspace' | 'idle'>

type Delivery = {
  readonly workspace: Workspace
  readonly ticket: number
  readonly revision: number
}

const deliveries = (
  requested: () => number,
  publish: ReturnType<typeof makeWorkspaceBases>['publish'],
  reader: Reader,
  changes: ThreadChanges,
) =>
  Stream.suspend(() => {
    let sent: Workspace | undefined
    let previousSnapshot: Workspace | undefined
    let previousArchiveRevision = 0
    let delivered = 0
    let revision = 0

    const cached = (snapshot: Workspace, archiveRevision: number, ticket: number) =>
      ticket === delivered &&
      snapshot === previousSnapshot &&
      archiveRevision === previousArchiveRevision

    const unread = (id: ThreadId) =>
      sent === undefined ||
      sent.threads.some(
        (row) => row.id === id && (row.status === 'Done' || row.unseenFailure === true),
      )

    const subscription = changes
      .subscribeWorkspace(unread)
      .pipe(
        Effect.tap((inbox) => reader.idle?.subscribe(() => inbox.wake('Durable')) ?? Effect.void),
      )

    let quietTicks = 0

    const shouldCheck = () =>
      !previousSnapshot || !reader.idle?.isSettled(previousSnapshot) || ++quietTicks >= 12

    return watchChanges(
      subscription,
      '5 seconds',
      (inbox, clock) => {
        const reads = pace(clock, 250_000_000n)
        let bypasses = 0

        const take = inbox.takeAfter((pending) =>
          bypasses < 2 && (pending.has('Interactive') || pending.has('Read'))
            ? 0n
            : reads.remaining(),
        )

        return Effect.gen(function* (): Effect.fn.Return<Delivery | undefined, WorkspaceError> {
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

          quietTicks = 0

          const ticket = requested()
          const archiveRevision = changes.archiveRevision()
          const snapshot = yield* reader.readWorkspace()

          if (cached(snapshot, archiveRevision, ticket)) {
            sent = previous

            return
          }

          previousSnapshot = snapshot

          previousArchiveRevision = archiveRevision

          sent = archiveRevision === 0 ? snapshot : { ...snapshot, archiveRevision }

          const changed = !Equal.equals(previous, sent)

          if (changed) {
            revision++
          } else if (ticket === delivered) {
            return
          }

          publish(sent, changed)

          delivered = ticket

          return { workspace: sent, ticket, revision }
        })
      },
      shouldCheck,
    )
  }).pipe(Stream.share({ capacity: 1, strategy: 'sliding', replay: 1 }))

export const makeWorkspaceFeed = Effect.fnUntraced(function* (
  reader: Reader,
  changes: ThreadChanges,
) {
  let requested = 0
  const { publish, acquireBase } = makeWorkspaceBases()
  const shared = yield* deliveries(() => requested, publish, reader, changes)

  const subscribe = (ticket: number) =>
    Stream.suspend(() => {
      let revision = 0

      return shared.pipe(
        Stream.filter((item) => {
          if ((!item.workspace.preview && item.ticket < ticket) || item.revision === revision) {
            return false
          }

          revision = item.revision

          return true
        }),
        Stream.map(({ workspace }) => workspace),
      )
    })

  return {
    acquireBase,
    watch: subscribe(0),
    fresh: Stream.suspend(() => {
      const ticket = ++requested

      changes.publishWorkspace('Resume')

      return subscribe(ticket)
    }),
  }
})

export const makeWorkspaceWatch = (reader: Reader, changes: ThreadChanges) =>
  Effect.map(makeWorkspaceFeed(reader, changes), ({ watch }) => watch)
