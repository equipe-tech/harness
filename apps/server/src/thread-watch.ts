import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadFrame, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Equal } from 'effect'

import { pace, watchChanges } from './thread-changes.ts'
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

type Source = {
  readonly changes: ThreadChanges
  readonly tail: (id: ThreadId) => ThreadTail | undefined
}

export const watchThread = (reader: Reader, { changes, tail }: Source, id: ThreadId) =>
  watchChanges(changes.subscribe(id), '2 seconds', (take, clock) => {
    const revisions = pace(clock, 250_000_000n)
    const details = pace(clock, 250_000_000n)
    const text = pace(clock, 50_000_000n)
    let sent: Sent | undefined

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

    return Effect.gen(function* () {
      if (sent === undefined) {
        return yield* refresh
      }

      const pending = yield* take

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

      const from = replacementOffset(sent.streaming, streaming)

      sent = { ...sent, streaming }

      text.mark()

      return { _tag: 'Streaming', from, text: streaming.slice(from) } satisfies ThreadFrame
    })
  })
