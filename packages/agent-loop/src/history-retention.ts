import type { ThreadId } from '@harness/contracts/ids'
import { ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

import { makeCompleteHistoryReaders } from './complete-history-readers.ts'
import { completeEvents, joinActive } from './complete-history.ts'
import { compressHistory, decompressHistory, hasCompressedReply } from './history-compression.ts'
import { followHistory } from './history-lineage.ts'
import type { RunHistory } from './run-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { eventCharacters } from './stored-tool-output.ts'

const idleMillis = 5 * 60 * 1000
const largestPackable = 2 * 1024 * 1024
const packsPerRead = 2
const bufferedEvents = 256
const recentLimit = 16

export type CachedHistory = RunHistory & {
  readonly revision: number
  readonly schema: number
  readonly usedAt: number
  readonly sharedCharacters?: number
  readonly prefix?: Pick<RunHistory, 'events' | 'characters'> | undefined
}

type PackedHistory = Omit<CachedHistory, 'events'> & {
  readonly packed: {
    readonly after: number
    readonly bytes: Uint8Array
    readonly tail: ReadonlyArray<ThreadEvent>
    readonly cost: number
    readonly active: WeakRef<ReadonlyArray<ThreadEvent>>
  }
}

export type Detail = Pick<
  CachedHistory,
  'events' | 'characters' | 'revision' | 'schema' | 'usedAt'
> & {
  readonly tail?:
    | (Pick<RunHistory, 'characters' | 'sizes'> & { readonly after: number })
    | undefined
}

const detailWeight = (entry: Detail) =>
  entry.characters + (entry.tail?.sizes.byteLength ?? 0) / Uint16Array.BYTES_PER_ELEMENT

export type HeldHistory = CachedHistory | PackedHistory

export const payloadCharacters = (entry: Pick<RunHistory, 'sizes'>) =>
  entry.sizes.reduce((sum, size) => sum + size, 0)

const weight = (entry: HeldHistory) =>
  entry.characters - (entry.sharedCharacters ?? 0) + (entry.prefix?.characters ?? 0)

export const omitPrefix = (entry: CachedHistory) =>
  entry.prefix ? { ...entry, prefix: undefined } : entry

export const lastSequence = (entry: Pick<CachedHistory, 'events'> | PackedHistory) =>
  'packed' in entry ? entry.packed.after : (entry.events.at(-1)?.sequence ?? 0)

const pack = (entry: CachedHistory): PackedHistory | undefined => {
  if (entry.prefix) {
    return undefined
  }

  const { events, ...data } = entry
  const bytes = Option.getOrUndefined(compressHistory(events))

  if (!bytes) {
    return undefined
  }

  const index = entry.characters - payloadCharacters(entry)

  const cost =
    index + Math.ceil((bytes.byteLength + entry.sizes.byteLength) / Uint16Array.BYTES_PER_ELEMENT)

  return cost < weight(entry)
    ? {
        ...data,
        packed: { after: lastSequence(entry), bytes, tail: [], cost, active: new WeakRef(events) },
      }
    : undefined
}

const decode = Schema.decodeUnknownSync(Schema.Array(ThreadEvent))

const unpack = Option.liftThrowable(({ bytes, tail }: PackedHistory['packed']) => {
  const before = decompressHistory(bytes, decode)
  const events = tail.length === 0 ? before : before.concat(tail)

  followHistory(undefined, events)

  return events
})

export const restoreHistory = (entry: HeldHistory): CachedHistory | undefined => {
  if ('events' in entry) {
    return entry
  }

  const { packed, ...data } = entry
  const active = packed.active.deref()

  if (active) {
    return { ...data, events: active }
  }

  const events = Option.getOrUndefined(unpack(packed))

  return events && { ...data, events, sharedCharacters: 0 }
}

export const makeHistoryRetention = (capacity: number) => {
  const readers = makeCompleteHistoryReaders(idleMillis)
  const details = new Map<ThreadId, Detail>()
  const entries = new Map<ThreadId, CachedHistory>()
  let confirmed = new WeakSet<CachedHistory['events']>()
  const reserve = new Map<ThreadId, PackedHistory>()
  const recent = new Map<ThreadId, { usedAt: number; history: WeakRef<CachedHistory> }>()
  const reserveLimit = Math.floor(capacity / 8)
  let retained = 0
  let packed = 0
  let viewed = 0

  const clear = () => {
    details.clear()

    entries.clear()

    reserve.clear()

    recent.clear()

    retained = 0

    packed = 0

    viewed = 0
  }

  const releaseDetail = (id: ThreadId) => {
    const entry = details.get(id)

    if (entry) {
      details.delete(id)

      viewed -= detailWeight(entry)
    }
  }

  const trimDetails = (now: number) => {
    for (const [id, entry] of details) {
      if (viewed + retained + packed <= capacity && now - entry.usedAt < idleMillis) {
        break
      }

      releaseDetail(id)
    }
  }

  const retainDetail = (id: ThreadId, entry: Detail | undefined) => {
    if (!entry) {
      return
    }

    releaseDetail(id)

    const size = detailWeight(entry)

    if (size + retained + packed > capacity) {
      return
    }

    details.set(id, entry)

    viewed += size

    trimDetails(entry.usedAt)
  }

  const forget = (id: ThreadId) => {
    recent.delete(id)

    const entry = entries.get(id)
    const prior = reserve.get(id)

    if (entry) {
      entries.delete(id)

      retained -= weight(entry)
    }

    if (prior) {
      reserve.delete(id)

      packed -= prior.packed.cost
    }
  }

  const prune = (now: number, limit: number) => {
    for (const [id, entry] of reserve) {
      if (packed <= limit && now - entry.usedAt < idleMillis) {
        break
      }

      forget(id)
    }
  }

  const expire = (now: number) => {
    readers.expire(now)

    for (const [id, entry] of recent) {
      if (now - entry.usedAt >= idleMillis) {
        recent.delete(id)
      }
    }

    for (const [id, entry] of entries) {
      if (now - entry.usedAt < idleMillis) {
        break
      }

      forget(id)

      const viewedAt = entry.prefix ? readers.viewedAt(id) : undefined

      if (viewedAt !== undefined) {
        retainDetail(id, {
          revision: entry.revision,
          schema: entry.schema,
          events: completeEvents(entry),
          characters: weight(entry),
          usedAt: viewedAt,
        })
      }
    }

    prune(now, reserveLimit)

    trimDetails(now)
  }

  const fits = (entry: CachedHistory) => retained + packed + weight(entry) <= capacity

  const displace = (id: ThreadId, entry: CachedHistory) => {
    if (recent.size >= recentLimit) {
      const oldest = recent.keys().next().value

      if (oldest !== undefined) {
        recent.delete(oldest)
      }
    }

    recent.set(id, { usedAt: entry.usedAt, history: new WeakRef(entry) })
  }

  const releasePrefixes = (size: number) => {
    for (const [id, held] of entries) {
      if (retained + packed + size <= capacity) {
        break
      }

      if (held.prefix) {
        entries.set(id, omitPrefix(held))

        retained -= held.prefix.characters
      }
    }
  }

  const makeSpace = (size: number, now: number) => {
    const limit = Math.min(reserveLimit, capacity - size)

    prune(now, limit)

    let attempts = 0

    for (const [id, entry] of entries) {
      if (retained + packed + size <= capacity) {
        break
      }

      forget(id)

      if (now - entry.usedAt >= idleMillis) {
        continue
      }

      if (entry.characters > largestPackable || entry.events.some(hasCompressedReply)) {
        displace(id, entry)

        continue
      }

      if (attempts >= packsPerRead) {
        continue
      }

      attempts++

      const smaller = pack(entry)

      if (smaller && smaller.packed.cost <= limit) {
        reserve.set(id, smaller)

        packed += smaller.packed.cost

        prune(now, limit)
      }
    }
  }

  const retain = (id: ThreadId, entry: CachedHistory) => {
    const size = weight(entry)

    if (size > capacity) {
      return
    }

    if (!fits(entry)) {
      releasePrefixes(size)

      makeSpace(size, entry.usedAt)
    }

    if (!entry.archive || entry.prefix) {
      releaseDetail(id)
    }

    entries.set(id, entry)

    confirmed.add(entry.events)

    retained += size

    trimDetails(entry.usedAt)
  }

  const promotionSpace = (free: number, prior: PackedHistory['packed']) =>
    retained === 0 ? free + prior.cost : free

  const peekReserve = (id: ThreadId) => {
    const held = reserve.get(id)
    const events = held?.packed.active.deref()

    return held && events ? { ...held, events } : undefined
  }

  const extendPacked = (id: ThreadId, held: HeldHistory, entry: CachedHistory) => {
    if (!('packed' in held) || reserve.get(id) !== held || entry.characters > largestPackable) {
      return false
    }

    const prior = held.packed
    const free = capacity - retained - packed
    const added = entry.sizes.length - held.sizes.length
    const expanded = weight(entry)

    if (expanded <= promotionSpace(free, prior) || prior.tail.length + added > bufferedEvents) {
      return false
    }

    const sizes = entry.sizes.byteLength - held.sizes.byteLength
    const extra = entry.characters - held.characters + sizes / Uint16Array.BYTES_PER_ELEMENT
    const cost = prior.cost + extra

    if (extra > free || packed + extra > reserveLimit || cost >= expanded) {
      return false
    }

    const { events, ...data } = entry
    const tail = added === 0 ? prior.tail : prior.tail.concat(events.slice(held.sizes.length))

    reserve.delete(id)

    reserve.set(id, {
      ...data,
      packed: {
        after: lastSequence(entry),
        bytes: prior.bytes,
        tail,
        cost,
        active: new WeakRef(events),
      },
    })

    packed += extra

    trimDetails(entry.usedAt)

    return true
  }

  const retainPrefix = (id: ThreadId, held: HeldHistory, complete: CachedHistory) => {
    const resident = entries.get(id)
    const cost = resident ? weight(resident) : (reserve.get(id)?.packed.cost ?? 0)
    const available = capacity - retained - packed + cost

    if (available < weight(held)) {
      return complete.events
    }

    const active = restoreHistory(held)

    if (!active) {
      return complete.events
    }

    const prefix = joinActive(active, complete)

    if (prefix.characters + weight(active) > available) {
      return complete.events
    }

    followHistory(undefined, prefix.events)

    forget(id)

    retain(id, { ...active, usedAt: complete.usedAt, prefix })

    return prefix.events
  }

  const attachPrefix = (
    id: ThreadId,
    complete: Pick<CachedHistory, 'events' | 'sizes' | 'usedAt'>,
  ) => {
    const active = entries.get(id)
    const prefix = active && joinActive(active, complete)

    if (!prefix || prefix.characters + retained + packed > capacity) {
      return undefined
    }

    followHistory(undefined, prefix.events)

    releaseDetail(id)

    entries.set(id, { ...active, prefix })

    retained += prefix.characters

    trimDetails(complete.usedAt)

    return prefix.events
  }

  const textAllowance = (rows: ReadonlyArray<SavedRow | { readonly characters: number }>) => {
    const remaining = Math.floor(capacity / 2) - retained - packed - viewed

    if (remaining <= 0) {
      return 0
    }

    let room = 2 * capacity

    for (const row of rows) {
      room -= 'characters' in row ? row.characters : eventCharacters(row)

      if (room <= 0) {
        return 0
      }
    }

    return Math.min(remaining, room)
  }

  return {
    textAllowance,
    clear,
    expire,
    extendPacked,
    peekReserve,
    fits,
    forget,
    get: (id: ThreadId) => entries.get(id) ?? reserve.get(id) ?? recent.get(id)?.history.deref(),
    requireValidation: () => {
      confirmed = new WeakSet()
    },
    peek: (id: ThreadId) => {
      const held = entries.get(id)

      return held && confirmed.has(held.events) ? held : undefined
    },
    retain,
    retainPrefix,
    attachPrefix,
    readers,
    detail: (id: ThreadId) => details.get(id),
    retainDetail,
    releaseDetail,
  }
}
