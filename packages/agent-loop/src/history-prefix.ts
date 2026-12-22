import type { ThreadEvent } from '@harness/contracts/thread-event'

import { hasCompressedReply, sharedReplyCharacters } from './history-compression.ts'
import { appendHistory } from './history-lineage.ts'
import { payloadCharacters } from './history-retention.ts'
import type { CachedHistory } from './history-retention.ts'
import { reduceRunHistory } from './run-history.ts'

export const completeEvents = ({ prefix, events }: CachedHistory) => {
  if (!prefix) {
    return events
  }

  const after = prefix.events.at(-1)?.sequence ?? 0
  const index = events.findIndex((event) => event.sequence > after)

  return index < 0 ? prefix.events : appendHistory(prefix.events, events.slice(index))
}

export const splitHistory = (
  { events, sizes }: Pick<CachedHistory, 'events' | 'sizes'>,
  sequence: number,
) => {
  const end = events.findLastIndex((event) => event.sequence === sequence) + 1

  return end === 0
    ? undefined
    : {
        before: { events: events.slice(0, end), sizes: sizes.subarray(0, end) },
        after: events.slice(end),
      }
}

export const reuseEvents = (
  source: ReadonlyArray<ThreadEvent>,
  added: ReadonlyArray<ThreadEvent>,
) => {
  const [first] = added
  const start = source.findLastIndex((event) => event.sequence === first?.sequence)

  if (start < 0) {
    return added
  }

  return added.map((event, index) => {
    const known = source[start + index]

    return known?.sequence === event.sequence &&
      !hasCompressedReply(known) &&
      !hasCompressedReply(event)
      ? known
      : event
  })
}

export const projectHistory = (entry: CachedHistory, keepPrefix: boolean) => {
  const history = reduceRunHistory(entry)

  if (history === entry) {
    return entry
  }

  const sharedCharacters = entry.sharedCharacters ? sharedReplyCharacters(history.events) : 0

  const prefix =
    keepPrefix && (!entry.archive || entry.prefix)
      ? {
          events: completeEvents(entry),
          characters:
            (entry.prefix?.characters ?? 0) +
            payloadCharacters(entry) -
            payloadCharacters(history) -
            ((entry.sharedCharacters ?? 0) - sharedCharacters),
        }
      : undefined

  return { ...entry, ...history, sharedCharacters, prefix }
}
