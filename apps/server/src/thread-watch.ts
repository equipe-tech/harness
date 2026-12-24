import { ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail, ThreadFrame, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, RcMap, Semaphore, Stream } from 'effect'

import type { IdleThreadView } from './idle-threads.ts'
import { pace, watchChanges } from './thread-changes.ts'
import type { PendingChanges, ThreadChanges } from './thread-changes.ts'
import { streamingText, unseenTextEvents } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import type { TimelineBases } from './timeline-bases.ts'
import type { ThreadRevision, WorkspaceReader } from './workspace.ts'

type Sent = {
  readonly revision: Omit<ThreadRevision, 'readSequence' | 'quotaCheck'>
  readonly sequence: number
  readonly completedSequence: number | undefined
  readonly failureSequence: number | undefined
  readonly unseenFailure: boolean | undefined
  readonly status: ThreadDetail['status']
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
  ...(detail.startup && { start: { ...detail.startup, startedAt: detail.lastActivityAt } }),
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

const changedFailureRead = ({ failureSequence, unseenFailure }: Sent, readSequence: number) =>
  failureSequence !== undefined && unseenFailure !== failureSequence > readSequence

export const replacementOffset = (previous: string, next: string) => {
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
  accepts: { readonly metadata: boolean; readonly patches?: TimelineBases | undefined } = {
    metadata: true,
  },
) =>
  Stream.suspend(() => {
    const patches = accepts.patches?.open()
    let idle: IdleThreadView | undefined
    const register = reader.idleThread
    const tick = register ? (wake: () => void) => register({ wake, view: () => idle }) : '2 seconds'

    return watchChanges(changes.subscribe(id), tick, (inbox, clock) => {
      const readers = { Immediate: reader.immediate ?? reader, Paced: reader }
      const reads = pace(clock, 250_000_000n)
      const text = pace(clock, 50_000_000n)
      let sent: Sent | undefined

      const urgent = (pending: PendingChanges) =>
        pending.has('Interactive') ||
        (pending.has('Read') && (sent?.status === 'Done' || sent?.unseenFailure === true))

      const retry = inbox.wait((pending) => (urgent(pending) ? 0n : reads.remaining()))

      const visibleTail = () => (sent?.revision.start === undefined ? tail(id) : undefined)

      const ahead = () => (visibleTail()?.sequence ?? 0) > (sent?.sequence ?? 0)

      const needsRefresh = (pending: PendingChanges) =>
        pending.has('Durable') || pending.has('Branch') || ahead()

      const take = inbox.takeAfter((pending) => {
        if (urgent(pending)) {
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

      const sameDetail = (
        previous: Sent,
        revision: Sent['revision'],
        readSequence: number,
        pending?: PendingChanges,
      ) =>
        !pending?.has('Branch') &&
        Equal.equals(previous.revision, revision) &&
        !ahead() &&
        !changedFailureRead(previous, readSequence)

      const lifecycleOnly = (
        revision: Sent['revision'],
        readSequence: number,
        pending?: PendingChanges,
      ) => {
        const { lifecycle } = revision

        if (
          !lifecycle ||
          !sent ||
          changedReadStatus(sent, readSequence) !== undefined ||
          !sameDetail(
            { ...sent, revision: { ...sent.revision, lifecycle } },
            revision,
            readSequence,
            pending,
          )
        ) {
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

      const refresh = Effect.fnUntraced(function* (
        priority: Priority,
        pending?: PendingChanges,
      ): Effect.fn.Return<ThreadFrame | undefined, WorkspaceError> {
        reads.mark()

        const { readSequence, quotaCheck, ...revision } = yield* readers[priority].revision(id)

        if (sent !== undefined && sameDetail(sent, revision, readSequence, pending)) {
          if (idle) {
            idle = { ...idle, quotaCheck }
          }

          const status = changedReadStatus(sent, readSequence)

          if (status === undefined) {
            return
          }

          if (accepts.metadata) {
            sent = { ...sent, status }

            return { _tag: 'Metadata', id, sequence: sent.sequence, status }
          }
        }

        const relabeled = lifecycleOnly(revision, readSequence, pending)

        if (relabeled) {
          return relabeled
        }

        const { detail, events, current, live, quotaCheck: observed } = yield* readCurrent(priority)
        const unseen = unseenTextEvents(current, detail.sequence, events)
        const streaming = streamingText(current, detail.sequence, unseen)

        sent = {
          revision: detailRevision(revision, detail, live),
          sequence: detail.sequence,
          completedSequence: projectThreadRun(events).completedSequence,
          ...failureRead(detail),
          status: detail.status,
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
