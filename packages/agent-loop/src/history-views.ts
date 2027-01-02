import type { ThreadId } from '@harness/contracts/ids'

import { rewindsHistory } from './active-history.ts'
import { completeEvents } from './complete-history.ts'
import { followHistory } from './history-lineage.ts'
import { continues, extendHistory, newerHistory, projectHistory } from './history-prefix.ts'
import type { Tail } from './history-prefix.ts'
import {
  lastSequence,
  makeHistoryRetention,
  omitPrefix,
  restoreHistory,
} from './history-retention.ts'
import type { CachedHistory, HeldHistory } from './history-retention.ts'
import { needsFullHistory, reduceRunHistory, reopensArchive } from './run-history.ts'
import type { RunRead } from './run-history.ts'

export const makeHistoryViews = (capacity: number) => {
  const histories = makeHistoryRetention(capacity)

  const retainView = (
    threadId: ThreadId,
    entry: CachedHistory,
    run: RunRead | undefined,
    checkCut: boolean,
  ) => {
    histories.forget(threadId)

    const projected = checkCut ? projectHistory(entry, histories.fits(entry)) : entry
    const full = needsFullHistory(projected.archive, run)

    if (full) {
      histories.readers.read(threadId, entry.usedAt)
    }

    const next =
      histories.readers.has(threadId) && histories.fits(projected)
        ? projected
        : omitPrefix(projected)

    const events = full ? completeEvents(next.prefix ? next : entry) : next.events

    histories.retain(
      threadId,
      full && next.prefix ? { ...next, prefix: { ...next.prefix, events } } : next,
    )

    return events
  }

  const remember = (
    threadId: ThreadId,
    entry: CachedHistory,
    run: RunRead | undefined,
    checkCut: boolean,
    publish = true,
  ) => {
    if (publish && !newerHistory(histories.get(threadId), entry)) {
      return retainView(threadId, entry, run, checkCut)
    }

    const active = checkCut ? reduceRunHistory(entry) : entry

    return needsFullHistory(active.archive, run) ? completeEvents(entry) : active.events
  }

  const rememberComplete = (threadId: ThreadId, entry: CachedHistory, run: RunRead | undefined) => {
    const held = histories.get(threadId)

    if (
      held &&
      !held.prefix &&
      needsFullHistory(held.archive, run) &&
      continues(held, entry) &&
      lastSequence(held) === lastSequence(entry)
    ) {
      return histories.retainPrefix(threadId, held, entry)
    }

    followHistory(undefined, entry.events)

    return remember(threadId, entry, run, true)
  }

  const withPrefix = (threadId: ThreadId, held: HeldHistory) => {
    const latest = histories.peek(threadId)

    return latest?.prefix && 'events' in held && latest.events === held.events ? latest : held
  }

  const extend = (
    id: ThreadId,
    held: HeldHistory,
    tail: Tail,
    usedAt: number,
    run: RunRead | undefined,
    publish: boolean,
  ) => {
    const cached =
      rewindsHistory(tail.events) || reopensArchive(held.archive, tail.events)
        ? undefined
        : restoreHistory(withPrefix(id, held))

    if (!cached) {
      return undefined
    }

    const current = { ...extendHistory(cached, tail, histories.detail(id)), usedAt }

    const checkCut = tail.events.some((event) => event._tag === 'HistoryCompacted')

    return publish && !checkCut && histories.extendPacked(id, held, current)
      ? current.events
      : remember(id, current, run, checkCut, publish)
  }

  const attachDetail = (
    threadId: ThreadId,
    complete: Pick<CachedHistory, 'revision' | 'schema' | 'events' | 'sizes' | 'usedAt'>,
  ) => {
    const active = histories.peek(threadId)

    return active?.archive &&
      !active.prefix &&
      continues(active, complete) &&
      lastSequence(active) <= lastSequence(complete)
      ? histories.attachPrefix(threadId, complete)
      : undefined
  }

  const detailBase = (threadId: ThreadId, watched: boolean) => {
    const cached = histories.peek(threadId) ?? histories.peekReserve(threadId)
    const detail = watched ? histories.detail(threadId) : undefined

    if (
      !cached ||
      (cached.archive && !cached.prefix) ||
      (detail && lastSequence(cached) < lastSequence(detail))
    ) {
      return detail
    }

    return {
      revision: cached.revision,
      schema: cached.schema,
      events: completeEvents(cached),
      characters: cached.characters + (cached.prefix?.characters ?? 0),
    }
  }

  return {
    ...histories,
    remember,
    rememberComplete,
    extend,
    attachDetail,
    detailBase,
  }
}
