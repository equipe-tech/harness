import { Schema } from 'effect'

export const FinishedList = Schema.Literals(['Workers', 'Commands'])

export type FinishedList = typeof FinishedList.Type

const shownFinished = 3

export const foldFinished = <A>(
  items: ReadonlyArray<A>,
  finishedAt: (item: A) => number | undefined,
  expanded: boolean,
  focused: (item: A) => boolean,
) => {
  const active = items.filter((item) => finishedAt(item) === undefined)

  const finished = items
    .filter((item) => finishedAt(item) !== undefined)
    .toSorted((left, right) => (finishedAt(right) ?? 0) - (finishedAt(left) ?? 0))

  const recent = finished.filter((item, index) => index < shownFinished || focused(item))

  if (finished.length < shownFinished + 2) {
    return { shown: items, folded: 0 }
  }

  return {
    shown: [...active, ...(expanded ? finished : recent)],
    folded: finished.length - (expanded ? shownFinished : recent.length),
  }
}
