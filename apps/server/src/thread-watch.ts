import { ThreadReadPolicy } from '@harness/agent-loop/thread-database'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail, ThreadFrame, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal, RcMap, Semaphore } from 'effect'

import { pace, watchChanges } from './thread-changes.ts'
import type { PendingChanges, ThreadChanges } from './thread-changes.ts'
import { streamingText, unseenTextEvents } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import type { ThreadRevision, WorkspaceReader } from './workspace.ts'

type Sent = {
  readonly revision: Omit<ThreadRevision, 'readSequence'>
  readonly sequence: number
  readonly completedSequence: number | undefined
  readonly status: ThreadDetail['status']
  readonly streaming: string
  readonly unseen: ReadonlyArray<ThreadEvent>
}

const detailRevision = (
  { start: _, ...revision }: Sent['revision'],
  detail: ThreadDetail,
  live: ThreadRevision['live'],
): Sent['revision'] => ({
  ...revision,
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

const replacementOffset = (previous: string, next: string) => {
  let offset = 0

  while (
    offset < previous.length &&
    offset < next.length &&
    previous.charCodeAt(offset) === next.charCodeAt(offset)
  ) {
    offset++
  }

  const last = next.charCodeAt(offset - 1)

  return last >= 0xd8_00 && last <= 0xdb_ff ? offset - 1 : offset
}

type Reader = Pick<WorkspaceReader['Service'], 'revision' | 'readThread'>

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
    revision: yield* queuedReads(reader.revision, 8),
    readThread: yield* queuedReads(reader.readThread, 8),
    immediate: {
      revision: yield* queuedReads(reader.revision, 2),
      readThread: yield* queuedReads(reader.readThread, 2),
    },
  }
})

type Priority = 'Immediate' | 'Paced'

type Source = {
  readonly changes: ThreadChanges
  readonly tail: (id: ThreadId) => ThreadTail | undefined
}

export const watchThread = (
  reader: Reader & { readonly immediate?: Reader },
  { changes, tail }: Source,
  id: ThreadId,
  readFrame: 'Metadata' | 'Detail' = 'Metadata',
) =>
  watchChanges(changes.subscribe(id), '2 seconds', (inbox, clock) => {
    const readers = { Immediate: reader.immediate ?? reader, Paced: reader }
    const reads = pace(clock, 250_000_000n)
    const text = pace(clock, 50_000_000n)
    let sent: Sent | undefined

    const urgent = (pending: PendingChanges) =>
      pending.has('Interactive') || (pending.has('Read') && sent?.status === 'Done')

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

    const refresh = Effect.fnUntraced(function* (
      priority: Priority,
      pending?: PendingChanges,
    ): Effect.fn.Return<ThreadFrame | undefined, WorkspaceError> {
      reads.mark()

      const { readSequence, ...revision } = yield* readers[priority].revision(id)

      if (
        sent !== undefined &&
        !pending?.has('Branch') &&
        Equal.equals(sent.revision, revision) &&
        !ahead()
      ) {
        const status = changedReadStatus(sent, readSequence)

        if (status === undefined) {
          return
        }

        if (readFrame === 'Metadata') {
          sent = { ...sent, status }

          return { _tag: 'Metadata', id, sequence: sent.sequence, status }
        }
      }

      const { detail, events, current, live } = yield* readCurrent(priority)
      const unseen = unseenTextEvents(current, detail.sequence, events)
      const streaming = streamingText(current, detail.sequence, unseen)

      sent = {
        revision: detailRevision(revision, detail, live),
        sequence: detail.sequence,
        completedSequence: projectThreadRun(events).completedSequence,
        status: detail.status,
        streaming,
        unseen,
      }

      return { _tag: 'Detail', thread: streaming === '' ? detail : { ...detail, streaming } }
    })

    return Effect.gen(function* () {
      if (sent === undefined) {
        return yield* refresh('Paced')
      }

      const pending = yield* take
      const immediate = urgent(pending)

      if (immediate || needsRefresh(pending)) {
        const frame = yield* refresh(immediate ? 'Immediate' : 'Paced', pending)

        if (frame?._tag !== 'Detail' && pending.has('Text')) {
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
  })
