import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Data, Effect, Option } from 'effect'

import { historyPrefix } from './history-lineage.ts'
import { latestInheritedCompaction, windowStart } from './history-scan.ts'
import type { InheritedCompaction } from './operational-state.ts'
import type { Inheritance, InheritedHistory } from './parent-threads.ts'
import { ThreadStoreError } from './thread-store-error.ts'

class InheritedHistoryMissing extends Data.TaggedError('InheritedHistoryMissing')<{
  readonly from: ThreadId
  readonly through: number
}> {}

type HistorySource = {
  readonly read: (
    id: ThreadId,
    through: number,
  ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
  readonly linkOf: (
    id: ThreadId,
  ) => Effect.Effect<Option.Option<Inheritance | null>, ThreadStoreError>
}

export const coversInherited = (
  summary: InheritedCompaction | undefined,
  { through }: Pick<Inheritance, 'through'>,
) => summary !== undefined && summary.firstKept > through

const sameHistory = (left: InheritedHistory, right: InheritedHistory) =>
  left.events.length === right.events.length &&
  left.events[0] === right.events[0] &&
  left.earlier === right.earlier &&
  left.summarized === right.summarized

export const inheritedHistories = ({ read, linkOf }: HistorySource) => {
  const held = new WeakMap<ThreadEvent, InheritedHistory>()

  const hold = (next: InheritedHistory) => {
    const last = next.events.at(-1)
    const known = last && held.get(last)

    if (known && sameHistory(known, next)) {
      return known
    }

    if (last) {
      held.set(last, next)
    }

    return next
  }

  const find = Effect.fnUntraced(function* ({
    from,
    through,
  }: Inheritance): Effect.fn.Return<InheritedHistory | undefined, ThreadStoreError> {
    const saved = yield* linkOf(from)

    if (Option.isNone(saved)) {
      return undefined
    }

    const complete = yield* read(from, through)
    const events = historyPrefix(complete, windowStart(complete, through + 1))

    if ((events.at(-1)?.sequence ?? 0) < through) {
      return undefined
    }

    const link = saved.value ?? undefined
    const summarized = latestInheritedCompaction(events)
    const history = { from, through, events, link, summarized, earlier: undefined }

    if (!link || coversInherited(summarized, link)) {
      return hold(history)
    }

    const earlier = yield* find(link)

    if (earlier) {
      return hold({ ...history, earlier })
    }

    const later = complete.find(
      (event): event is InheritedCompaction =>
        event._tag === 'InheritedHistoryCompacted' && coversInherited(event, link),
    )

    return later && hold({ ...history, summarized: later })
  })

  return (link: Inheritance) =>
    Effect.flatMap(find(link), (history) =>
      history
        ? Effect.succeed(history)
        : Effect.fail(
            new ThreadStoreError({
              operation: 'read',
              cause: new InheritedHistoryMissing({ from: link.from, through: link.through }),
            }),
          ),
    )
}
