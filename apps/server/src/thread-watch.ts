import { ReaderPriority, ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail, ThreadFrame, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { BigInt, Effect, Equal, RcMap, Semaphore, Stream } from 'effect'

import type { IdleThreadView } from './idle-threads.ts'
import { withStartupProgress } from './startup-progress.ts'
import { pace, watchChanges } from './thread-changes.ts'
import type { PendingChanges, ThreadChanges } from './thread-changes.ts'
import { streamingText, unseenTextEvents } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import type { TimelineBases } from './timeline-bases.ts'
import type { ThreadRevision } from './workspace-thread-revision.ts'
import type { WorkspaceReader } from './workspace.ts'

type Sent = {
  readonly teamChanged?: Effect.Effect<boolean, WorkspaceError> | undefined
  readonly revision: Omit<ThreadRevision, 'readSequence' | 'quotaCheck'>
  readonly sequence: number
  readonly completedSequence: number | undefined
  readonly failureSequence: number | undefined
  readonly unseenFailure: boolean | undefined
  readonly status: ThreadDetail['status']
  readonly runId: ThreadDetail['runId']
  readonly streaming: string
  readonly unseen: ReadonlyArray<ThreadEvent>
}

const detailRevision = (
  { start: _start, cwd: _cwd, lifecycle: _lifecycle, ...revision }: Sent['revision'],
  detail: ThreadDetail,
  live: ThreadRevision['live'],
): Sent['revision'] => ({
  ...revision,
  ...(detail.lifecycle && { lifecycle: detail.lifecycle }),
  ...(detail.cwd !== undefined && { cwd: detail.cwd }),
  ...(detail.startup && {
    start: {
      ...detail.startup,
      startedAt: detail.lastActivityAt,
      group: detail.group ?? null,
    },
  }),
  branch: detail.branch ?? null,
  live,
  quota: detail.meters?.quota,
})

const changedReadStatus = ({ completedSequence, status }: Sent, readSequence: number) => {
  if (completedSequence === undefined) {
    return
  }

  const next = completedSequence > readSequence ? 'Done' : 'Idle'

  return next === status ? undefined : next
}

const failureRead = ({ alert, unseenFailure }: ThreadDetail) => ({
  failureSequence: alert?.kind === 'Failed' ? alert.sequence : undefined,
  unseenFailure,
})

type Accepts = {
  readonly metadata: boolean
  readonly failureReads?: boolean
  readonly patches?: TimelineBases | undefined
}

const readUpdate = (
  id: ThreadId,
  sent: Sent,
  readSequence: number,
  accepts: Accepts,
): { readonly sent: Sent; readonly frame: ThreadFrame | undefined } | undefined => {
  const { sequence, failureSequence } = sent
  const unseenFailure = failureSequence !== undefined && failureSequence > readSequence

  if (failureSequence !== undefined && sent.unseenFailure !== unseenFailure) {
    return accepts.failureReads
      ? {
          sent: { ...sent, unseenFailure },
          frame: { _tag: 'FailureRead', id, sequence, unseenFailure },
        }
      : undefined
  }

  const status = changedReadStatus(sent, readSequence)

  if (status === undefined) {
    return { sent, frame: undefined }
  }

  return accepts.metadata
    ? { sent: { ...sent, status }, frame: { _tag: 'Metadata', id, sequence, status } }
    : undefined
}

const replacementOffset = (previous: string, next: string) => {
  let offset = next.startsWith(previous) ? previous.length : 0
  let end = Math.min(previous.length, next.length)

  while (offset < end) {
    const middle = Math.ceil((offset + end) / 2)

    if (next.startsWith(previous.slice(offset, middle), offset)) {
      offset = middle
    } else {
      end = middle - 1
    }
  }

  const last = next.charCodeAt(offset - 1)

  return last >= 0xd8_00 && last <= 0xdb_ff ? offset - 1 : offset
}

type Reader = Pick<WorkspaceReader['Service'], 'revision' | 'readThread' | 'idleThread'>

const queuedReads = Effect.fnUntraced(function* <A>(
  read: (id: ThreadId) => Effect.Effect<A, WorkspaceError>,
  capacity: number,
) {
  const permits = yield* Semaphore.make(capacity)

  const pending: RcMap.RcMap<ThreadId, A, WorkspaceError> = yield* RcMap.make({
    lookup: (id: ThreadId) =>
      Effect.gen(function* () {
        yield* Effect.yieldNow

        yield* permits.takeScoped(1)

        yield* RcMap.invalidate(pending, id)

        return yield* read(id).pipe(Effect.provideService(ThreadReadPolicy, () => 'Wait'))
      }),
  })

  return (id: ThreadId) => Effect.scoped(RcMap.get(pending, id))
})

export const makeThreadWatchReads = Effect.fnUntraced(function* (reader: Reader) {
  return {
    ...(reader.idleThread && { idleThread: reader.idleThread }),
    revision: yield* queuedReads(reader.revision, 8),
    readThread: yield* queuedReads(reader.readThread, 8),
    immediate: {
      revision: yield* queuedReads(reader.revision, 2),
      readThread: yield* queuedReads(reader.readThread, 2),
    },
  }
})

const checkRun = (detail: ThreadDetail) =>
  detail.runId !== undefined || detail.status === 'Failed' || detail.status === 'Running'

const carriesText = (frame: ThreadFrame | undefined) =>
  frame?._tag === 'Detail' || frame?._tag === 'Patch'

type Priority = 'Immediate' | 'Paced'

type Source = {
  readonly changes: ThreadChanges
  readonly tail: (id: ThreadId) => ThreadTail | undefined
}

export const watchThread = (
  reader: Reader & { readonly immediate?: Reader },
  { changes, tail }: Source,
  id: ThreadId,
  accepts: Accepts = { metadata: true },
) =>
  Stream.suspend(() => {
    const patches = accepts.patches?.open()
    let idle: IdleThreadView | undefined
    const register = reader.idleThread
    const tick = register ? (wake: () => void) => register({ wake, view: () => idle }) : '2 seconds'

    return watchChanges(changes.subscribe(id), tick, (inbox, clock) => {
      const readers = {
        Immediate: withStartupProgress(reader.immediate ?? reader, changes.startup),
        Paced: withStartupProgress(reader, changes.startup),
      }

      const reads = pace(clock, 250_000_000n)
      const text = pace(clock, 50_000_000n)
      let sent: Sent | undefined

      const urgent = (pending: PendingChanges) =>
        pending.has('Interactive') ||
        (pending.has('Read') && (sent?.status === 'Done' || sent?.unseenFailure === true))

      const retry = inbox.wait((pending) => (urgent(pending) ? 0n : reads.remaining()))

      const visibleTail = () => (sent?.revision.start === undefined ? tail(id) : undefined)

      const ahead = () => (visibleTail()?.sequence ?? 0) > (sent?.sequence ?? 0)

      const released = (pending: PendingChanges) =>
        pending.has('RunEnded') &&
        pending.has('Released') &&
        sent?.status === 'Running' &&
        sent.runId !== undefined &&
        visibleTail() === undefined

      const streamBeforeRecheck = (pending: PendingChanges) => {
        if (!pending.has('Text') || sent?.status !== 'Running' || sent.runId === undefined) {
          return false
        }

        const current = visibleTail()

        return (
          current?.sequence === sent.sequence &&
          current.uncommitted?.runId === sent.runId &&
          BigInt.max(0n, text.remaining()) < reads.remaining()
        )
      }

      const needsRefresh = (pending: PendingChanges) =>
        pending.has('Durable') ||
        pending.has('Branch') ||
        ahead() ||
        (pending.has('Recheck') && !streamBeforeRecheck(pending))

      const take = inbox.takeAfter((pending) => {
        if (urgent(pending) || released(pending)) {
          return 0n
        }

        if (needsRefresh(pending)) {
          return reads.remaining()
        }

        return pending.has('Text') ? text.remaining() : 0n
      })

      const readCurrent = Effect.fnUntraced(function* (priority: Priority) {
        let remaining = 3

        while (true) {
          reads.mark()

          inbox.beginDetail()

          const saved = yield* readers[priority].readThread(id)
          const current = saved.detail.starting ? undefined : tail(id)

          if ((current?.sequence ?? 0) <= saved.detail.sequence) {
            return { ...saved, current }
          }

          if (--remaining === 0) {
            return { ...saved, current: undefined }
          }

          if (priority === 'Paced') {
            yield* retry
          }
        }
      })

      const sameDetail = (previous: Sent, revision: Sent['revision'], pending?: PendingChanges) =>
        !pending?.has('Branch') && Equal.equals(previous.revision, revision) && !ahead()

      const lifecycleOnly = (
        revision: Sent['revision'],
        readSequence: number,
        pending?: PendingChanges,
      ) => {
        const { lifecycle } = revision

        if (!lifecycle || !sent) {
          return
        }

        const read = readUpdate(id, sent, readSequence, accepts)
        const previous = { ...sent, revision: { ...sent.revision, lifecycle } }

        if (!read || read.frame || !sameDetail(previous, revision, pending)) {
          return
        }

        const streaming = streamingText(visibleTail(), sent.sequence, sent.unseen)
        const { status, unseenFailure } = sent
        const frame = patches?.lifecycleFrame({ lifecycle, status, streaming, unseenFailure })

        if (frame) {
          sent = { ...sent, revision, streaming }
        }

        return frame
      }

      const readUnlessInteractive = (priority: Priority, pending?: PendingChanges) => {
        const completion =
          priority === 'Paced' && pending && released(pending) ? pending : undefined

        const reserveLastUntil = reads.deadline()

        return <A extends object>(work: Effect.Effect<A, WorkspaceError>) => {
          if (!completion) {
            return work
          }

          const early = Effect.provideService(work, ReaderPriority, { reserveLastUntil })

          return Effect.map(Effect.raceFirst(early, inbox.interactive), (result) => {
            if (result === undefined) {
              completion.forEach(inbox.wake)
            }

            return result
          })
        }
      }

      const readMetadata = (
        revision: Sent['revision'],
        readSequence: number,
        pending?: PendingChanges,
      ) =>
        sent !== undefined && sameDetail(sent, revision, pending)
          ? readUpdate(id, sent, readSequence, accepts)
          : undefined

      const retainedFrame = Effect.fnUntraced(function* (
        revision: Sent['revision'],
        readSequence: number,
        quotaCheck: ThreadRevision['quotaCheck'],
        pending?: PendingChanges,
      ) {
        if (sent?.teamChanged && sent.sequence === revision.sequence && (yield* sent.teamChanged)) {
          return
        }

        const update = readMetadata(revision, readSequence, pending)

        if (update) {
          if (idle) {
            idle = { ...idle, quotaCheck }
          }

          sent = update.sent

          return update
        }

        const frame = lifecycleOnly(revision, readSequence, pending)

        return frame ? { frame } : undefined
      })

      const refresh = Effect.fnUntraced(function* (
        priority: Priority,
        pending?: PendingChanges,
      ): Effect.fn.Return<ThreadFrame | undefined, WorkspaceError> {
        const read = readUnlessInteractive(priority, pending)

        reads.mark()

        const checked = yield* read(readers[priority].revision(id))

        if (!checked) {
          return
        }

        const { readSequence, quotaCheck, ...revision } = checked
        const retained = yield* retainedFrame(revision, readSequence, quotaCheck, pending)

        if (retained) {
          return retained.frame
        }

        const saved = yield* read(readCurrent(priority))

        if (!saved) {
          return
        }

        const { detail, events, current, live, quotaCheck: observed } = saved
        const unseen = unseenTextEvents(current, detail.sequence, events)
        const streaming = streamingText(current, detail.sequence, unseen)

        sent = {
          revision: detailRevision(revision, detail, live),
          teamChanged: saved.teamChanged,
          sequence: detail.sequence,
          completedSequence: detail.waitingFor
            ? undefined
            : projectThreadRun(events).completedSequence,
          ...failureRead(detail),
          status: detail.status,
          runId: detail.runId,
          streaming,
          unseen,
        }

        idle = {
          id,
          quotaCheck: observed,
          cwd: detail.cwd,
          branch: detail.branch ?? null,
          live,
          checkRun: checkRun(detail),
          ahead,
        }

        const thread = streaming === '' ? detail : { ...detail, streaming }

        return patches ? patches.frame(thread) : { _tag: 'Detail', thread }
      })

      return Effect.gen(function* () {
        if (sent === undefined) {
          return yield* refresh('Paced')
        }

        const pending = yield* take
        const immediate = urgent(pending)

        if (immediate || needsRefresh(pending)) {
          const frame = yield* refresh(immediate ? 'Immediate' : 'Paced', pending)

          if (!carriesText(frame) && pending.has('Text')) {
            inbox.wake('Text')
          }

          return frame
        }

        if (!pending.has('Text')) {
          return
        }

        if (pending.has('Recheck')) {
          inbox.wake('Recheck')
        }

        const current = visibleTail()
        const streaming = streamingText(current, sent.sequence, sent.unseen)

        if (streaming === sent.streaming) {
          return
        }

        const from = replacementOffset(sent.streaming, streaming)

        sent = { ...sent, streaming }

        text.mark()

        return { _tag: 'Streaming', from, text: streaming.slice(from) } satisfies ThreadFrame
      })
    }).pipe(Stream.ensuring(Effect.sync(() => patches?.close())))
  })
