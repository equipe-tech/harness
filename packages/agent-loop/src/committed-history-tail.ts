import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { residentCharacters } from './database-protocol.ts'
import type { AppendResult } from './database-protocol.ts'
import type { CachedHistory } from './history-retention.ts'
import type { RunHistory } from './run-history.ts'

type Committed = Extract<AppendResult, { _tag: 'Committed' }>

type Suffix = Pick<RunHistory, 'events' | 'characters' | 'sizes'>

const maxThreads = 64
const maxEvents = 32

type Tail = {
  readonly base: WeakRef<CachedHistory>
  readonly after: number
  readonly events: Array<ThreadEvent>
  readonly sizes: Array<number>
  characters: number
}

const extend = (tail: Tail, { receipts, additions }: Committed) => {
  if (
    !additions ||
    additions.length !== receipts.length ||
    tail.events.length + receipts.length > maxEvents
  ) {
    return false
  }

  let cursor = tail.after + tail.events.length

  for (const [index, { sequence, recordedAt }] of receipts.entries()) {
    const added = additions[index]

    if (
      !added ||
      sequence !== cursor + 1 ||
      tail.characters + added.characters > residentCharacters
    ) {
      return false
    }

    cursor = sequence

    tail.characters += added.characters

    tail.sizes.push(added.characters)

    tail.events.push({ ...added.event, sequence, recordedAt })
  }

  return true
}

export const makeCommittedHistoryTail = (entries: ReadonlyMap<ThreadId, CachedHistory>) => {
  const tails = new Map<ThreadId, Tail>()

  const record = (id: ThreadId, result: Committed) => {
    const base = entries.get(id)

    if (!base) {
      return
    }

    const known = tails.get(id)

    const tail =
      known?.base.deref() === base
        ? known
        : {
            base: new WeakRef(base),
            after: base.events.at(-1)?.sequence ?? 0,
            events: [],
            sizes: [],
            characters: 0,
          }

    if (!extend(tail, result)) {
      tails.delete(id)

      return
    }

    if (tails.size < maxThreads || known) {
      tails.set(id, tail)
    }
  }

  const take = (id: ThreadId, held: CachedHistory) => {
    const tail = tails.get(id)

    tails.delete(id)

    return tail?.base.deref() === held ? tail : undefined
  }

  const cursor = (id: ThreadId, held: CachedHistory) => {
    const tail = tails.get(id)

    return tail?.base.deref() === held ? tail.after + tail.events.length : undefined
  }

  return {
    record,
    take,
    cursor,
    forget: (id: ThreadId) => tails.delete(id),
    clear: () => tails.clear(),
  }
}

export const prependCommitted = (local: Tail, later: Suffix): Suffix => {
  const sizes = new Uint32Array(local.sizes.length + later.sizes.length)

  sizes.set(local.sizes)

  sizes.set(later.sizes, local.sizes.length)

  return {
    events: local.events.concat(later.events),
    characters: local.characters + later.characters,
    sizes,
  }
}
