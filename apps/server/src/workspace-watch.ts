import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, Stream } from 'effect'

import type { Rooms } from './rooms.ts'
import { withoutSideChats } from './side-chat-handlers.ts'
import { pace, watchChanges } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { makeWorkspaceBases } from './workspace-bases.ts'
import type { WorkspaceReader } from './workspace.ts'

type Reader = Pick<WorkspaceReader['Service'], 'readWorkspace' | 'idle'>

type Publication = { readonly workspace: Workspace; readonly revision: number }

type Delivery = {
  readonly ticket: number
  readonly complete: Publication
  readonly withoutSideChats: Publication
}

type Bases = ReturnType<typeof makeWorkspaceBases>

export type WorkspaceFeed = Pick<Bases, 'acquireBase'> & {
  readonly watch: Stream.Stream<Workspace, WorkspaceError>
  readonly fresh: Stream.Stream<Workspace, WorkspaceError>
}

const publications = (publish: Bases['publish']) => {
  let last: Workspace | undefined
  let revision = 0

  return (workspace: Workspace, changed = !Equal.equals(last, workspace)): Publication => {
    if (changed) {
      revision++
    }

    last = workspace

    publish(workspace, changed)

    return { workspace, revision }
  }
}

const withWorkspaceChanges = (
  snapshot: Workspace,
  archiveRevision: number,
  rooms: Workspace['rooms'],
) =>
  archiveRevision === 0 && !rooms
    ? snapshot
    : { ...snapshot, ...(archiveRevision && { archiveRevision }), ...(rooms && { rooms }) }

const deliveries = (
  requested: () => number,
  complete: Bases,
  filtered: Bases,
  reader: Reader,
  changes: ThreadChanges,
  rooms: Pick<Rooms['Service'], 'summaries'> | undefined,
) =>
  Stream.suspend(() => {
    let sent: Workspace | undefined
    let previousSnapshot: Workspace | undefined
    let previousArchiveRevision = 0
    let previousRooms: Workspace['rooms']
    let delivered = 0
    const publishComplete = publications(complete.publish)
    const publishFiltered = publications(filtered.publish)

    const cached = (
      snapshot: Workspace,
      archiveRevision: number,
      ticket: number,
      summaries: Workspace['rooms'],
    ) =>
      ticket === delivered &&
      snapshot === previousSnapshot &&
      summaries === previousRooms &&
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
          const summaries = rooms?.summaries
          const snapshot = yield* reader.readWorkspace()

          if (cached(snapshot, archiveRevision, ticket, summaries)) {
            sent = previous

            return
          }

          previousSnapshot = snapshot

          previousArchiveRevision = archiveRevision

          previousRooms = summaries

          sent = withWorkspaceChanges(snapshot, archiveRevision, summaries)

          const changed = !Equal.equals(previous, sent)

          if (!changed && ticket === delivered) {
            return
          }

          delivered = ticket

          return {
            ticket,
            complete: publishComplete(sent, changed),
            withoutSideChats: publishFiltered(withoutSideChats(sent)),
          }
        })
      },
      shouldCheck,
    )
  }).pipe(Stream.share({ capacity: 1, strategy: 'sliding', replay: 1 }))

export const makeWorkspaceFeed = Effect.fnUntraced(function* (
  reader: Reader,
  changes: ThreadChanges,
  rooms?: Pick<Rooms['Service'], 'summaries'>,
) {
  let requested = 0
  const complete = makeWorkspaceBases()
  const filtered = makeWorkspaceBases()
  const shared = yield* deliveries(() => requested, complete, filtered, reader, changes, rooms)

  const feedOf = (view: 'complete' | 'withoutSideChats', { acquireBase }: Bases): WorkspaceFeed => {
    const subscribe = (ticket: number) =>
      Stream.suspend(() => {
        let revision = 0

        return shared.pipe(
          Stream.filter((item) => {
            const { workspace, revision: next } = item[view]

            if ((!workspace.preview && item.ticket < ticket) || next === revision) {
              return false
            }

            revision = next

            return true
          }),
          Stream.map((item) => item[view].workspace),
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
  }

  return {
    ...feedOf('complete', complete),
    withoutSideChats: feedOf('withoutSideChats', filtered),
  }
})

export const makeWorkspaceWatch = (reader: Reader, changes: ThreadChanges) =>
  Effect.map(makeWorkspaceFeed(reader, changes), ({ watch }) => watch)
