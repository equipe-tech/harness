import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadFrame, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Duration, Effect, Equal, Stream } from 'effect'

import type { ThreadChanges } from './thread-changes.ts'
import { streamingText, unseenTextEvents } from './thread-outputs.ts'
import type { ThreadTail } from './thread-outputs.ts'
import type { ThreadRevision, WorkspaceReader } from './workspace.ts'

type Sent = {
  readonly revision: ThreadRevision
  readonly sequence: number
  readonly streaming: string
  readonly unseen: ReadonlyArray<ThreadEvent>
}

type Reader = Pick<WorkspaceReader['Service'], 'revision' | 'readThread'>

type Source = {
  readonly changes: ThreadChanges
  readonly tail: (id: ThreadId) => ThreadTail | undefined
}

const pace = (clock: Clock.Clock, interval: bigint) => {
  let due = 0n

  return {
    wait: Effect.suspend(() => {
      const remaining = due - clock.monotonicTimeNanosUnsafe()

      return remaining > 0n ? Effect.sleep(Duration.nanos(remaining)) : Effect.void
    }),
    mark: () => {
      due = clock.monotonicTimeNanosUnsafe() + interval
    },
  }
}

export const watchThread = (reader: Reader, { changes, tail }: Source, id: ThreadId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inbox = yield* changes.subscribe(id)
      const clock = yield* Clock.Clock
      const revisions = pace(clock, 250_000_000n)
      const details = pace(clock, 250_000_000n)
      const text = pace(clock, 50_000_000n)
      let sent: Sent | undefined

      yield* Effect.sleep('2 seconds').pipe(
        Effect.andThen(Effect.sync(() => inbox.wake('Durable'))),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true }),
      )

      const readDetail = Effect.fnUntraced(function* (
        revision: ThreadRevision,
      ): Effect.fn.Return<ThreadFrame, WorkspaceError> {
        let remaining = 3

        while (true) {
          yield* details.wait

          details.mark()

          const { detail, events } = yield* reader.readThread(id)
          const current = tail(id)
          const stale = (current?.sequence ?? 0) > detail.sequence

          if (stale && --remaining > 0) {
            continue
          }

          const unseen = stale ? [] : unseenTextEvents(current, detail.sequence, events)
          const streaming = stale ? '' : streamingText(current, detail.sequence, unseen)

          sent = {
            revision: { ...revision, quota: detail.meters?.quota },
            sequence: detail.sequence,
            streaming,
            unseen,
          }

          return { _tag: 'Detail', thread: streaming === '' ? detail : { ...detail, streaming } }
        }
      })

      const refresh = Effect.gen(function* () {
        yield* revisions.wait

        revisions.mark()

        const revision = yield* reader.revision(id)

        if (
          sent !== undefined &&
          Equal.equals(sent.revision, revision) &&
          (tail(id)?.sequence ?? 0) <= sent.sequence
        ) {
          return
        }

        return yield* readDetail(revision)
      })

      const next = Effect.gen(function* () {
        if (sent === undefined) {
          return yield* refresh
        }

        const pending = yield* inbox.take

        if (pending.has('Durable')) {
          const detail = yield* refresh

          if (detail !== undefined) {
            return detail
          }
        }

        if (!pending.has('Text')) {
          return
        }

        yield* text.wait

        const current = tail(id)

        if ((current?.sequence ?? 0) > sent.sequence) {
          return yield* refresh
        }

        const streaming = streamingText(current, sent.sequence, sent.unseen)

        if (streaming === sent.streaming) {
          return
        }

        const from = streaming.startsWith(sent.streaming) ? sent.streaming.length : 0

        sent = { ...sent, streaming }

        text.mark()

        return { _tag: 'Streaming', from, text: streaming.slice(from) } satisfies ThreadFrame
      })

      return Stream.fromEffectRepeat(next).pipe(Stream.filter((frame) => frame !== undefined))
    }),
  )
