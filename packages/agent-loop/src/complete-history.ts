import { appendHistory } from './history-lineage.ts'
import type { CachedHistory } from './history-retention.ts'
import type { RunHistory } from './run-history.ts'

export const completeEvents = ({ prefix, events }: CachedHistory) => {
  if (!prefix) {
    return events
  }

  const after = prefix.events.at(-1)?.sequence ?? 0
  const index = events.findIndex((event) => event.sequence > after)

  return index < 0 ? prefix.events : appendHistory(prefix.events, events.slice(index))
}

export const joinActive = (
  active: CachedHistory,
  complete: Pick<RunHistory, 'events' | 'sizes'>,
) => {
  let characters = 0
  let index = 0

  const events = complete.events.map((event, position) => {
    const kept = active.events[index]

    if (kept?.sequence !== event.sequence) {
      characters += complete.sizes[position] ?? 0

      return event
    }

    index++

    return kept
  })

  return { events, characters }
}
