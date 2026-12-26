import type { ThreadEvent } from '@harness/contracts/thread-event'

import { completeEvents } from './complete-history.ts'
import { hasCompressedReply, sharedReplyCharacters } from './history-compression.ts'
import { appendHistory } from './history-lineage.ts'
import { lastSequence, payloadCharacters } from './history-retention.ts'
import type { CachedHistory, Detail, HeldHistory } from './history-retention.ts'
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

export const newerHistory = (held: HeldHistory | undefined, loaded: CachedHistory) =>
  held !== undefined &&
  held.schema === loaded.schema &&
  (held.revision > loaded.revision ||
    (held.revision === loaded.revision && lastSequence(held) > lastSequence(loaded)))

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

export type Tail = Pick<RunHistory, 'events' | 'sizes' | 'characters'>

export const watchedDetail = (
  previous: Detail | undefined,
  active: HeldHistory | undefined,
  base: Version & Pick<RunHistory, 'events' | 'characters'>,
  events: RunHistory['events'],
  added: Tail,
  usedAt: number,
): Detail | undefined => {
  if (base !== previous && events === base.events) {
    return undefined
  }

  const { characters, sizes } = added

  const prior =
    base === previous && active && previous.tail?.after === lastSequence(active)
      ? previous.tail
      : undefined

  const tail = prior
    ? {
        after: prior.after,
        characters: prior.characters + characters,
        sizes: appendSizes(prior.sizes, sizes),
      }
    : { after: lastSequence(base), characters, sizes }

  return {
    revision: base.revision,
    schema: base.schema,
    events,
    usedAt,
    characters: base.characters + characters,
    tail: events === base.events ? previous?.tail : tail,
  }
}

export const tailCursor = (base: Version, after: number, detail: Detail | undefined) => {
  if (!detail?.tail || detail.tail.after !== after || !continues(base, detail)) {
    return { after, watched: undefined }
  }

  const { sizes, characters } = detail.tail

  return {
    after: lastSequence(detail),
    watched: { events: detail.events.slice(-sizes.length), sizes, characters },
  }
}

export const joinTails = (watched: Tail | undefined, added: Tail): Tail => {
  if (!watched || added.events.length === 0) {
    return watched ?? added
  }

  return {
    events: watched.events.concat(added.events),
    sizes: appendSizes(watched.sizes, added.sizes),
    characters: watched.characters + added.characters,
  }
}

export const extendHistory = (
  cached: CachedHistory,
  tail: Tail,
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
