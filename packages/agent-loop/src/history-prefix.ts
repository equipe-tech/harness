import type { ThreadEvent } from '@harness/contracts/thread-event'

import { completeEvents } from './complete-history.ts'
import { hasCompressedReply, sharedReplyCharacters } from './history-compression.ts'
import { appendHistory } from './history-lineage.ts'
import { payloadCharacters } from './history-retention.ts'
import type { CachedHistory } from './history-retention.ts'
import { reduceRunHistory } from './run-history.ts'
import type { RunHistory } from './run-history.ts'

const reuseEvents = (source: ReadonlyArray<ThreadEvent>, added: ReadonlyArray<ThreadEvent>) => {
  const [first] = added

  if (first === undefined || first.sequence > (source.at(-1)?.sequence ?? 0)) {
    return added
  }

  const start = source.findLastIndex((event) => event.sequence === first.sequence)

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

type Version = Pick<CachedHistory, 'revision' | 'schema'>

export const continues = (cached: Version, version: Version | undefined) =>
  version?.schema === cached.schema && version.revision === cached.revision

export const reuseHeld = (
  held: (Version & Pick<CachedHistory, 'events'>) | undefined,
  version: Version | undefined,
  added: ReadonlyArray<ThreadEvent>,
) => (held && continues(held, version) ? reuseEvents(held.events, added) : added)

const appendSizes = (prior: Uint32Array, added: Uint32Array) => {
  if (added.length === 0) {
    return prior
  }

  const sizes = new Uint32Array(prior.length + added.length)

  sizes.set(prior)

  sizes.set(added, prior.length)

  return sizes
}

export const extendHistory = (
  cached: CachedHistory,
  tail: Pick<RunHistory, 'events' | 'sizes' | 'characters'>,
  detail: (Version & Pick<CachedHistory, 'events'>) | undefined,
) => {
  const { prefix } = cached
  const end = prefix?.events.at(-1)?.sequence ?? 0
  const ahead = detail && (detail.events.at(-1)?.sequence ?? 0) >= end
  const source = prefix && !ahead ? { ...cached, events: prefix.events } : detail
  const added = reuseHeld(source, cached, tail.events)

  const shared = added.reduce(
    (sum, event, index) =>
      event.sequence > end || event === tail.events[index] ? sum : sum + (tail.sizes[index] ?? 0),
    0,
  )

  return {
    ...cached,
    events: appendHistory(cached.events, added),
    characters: cached.characters + tail.characters,
    sizes: appendSizes(cached.sizes, tail.sizes),
    prefix: prefix && { ...prefix, characters: prefix.characters - shared },
  }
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
