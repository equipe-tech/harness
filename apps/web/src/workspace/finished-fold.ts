import { Schema } from 'effect'

export const FinishedList = Schema.Literals(['Workers', 'Commands'])

export type FinishedList = typeof FinishedList.Type

const shownFinished = 3

export const foldFinished = <A>(
  items: ReadonlyArray<A>,
  finishedAt: (item: A) => number | undefined,
  expanded: boolean,
) => {
  const active = items.filter((item) => finishedAt(item) === undefined)

  const finished = items
    .filter((item) => finishedAt(item) !== undefined)
    .toSorted((left, right) => (finishedAt(right) ?? 0) - (finishedAt(left) ?? 0))

  const folded = finished.length - shownFinished

  return folded < 2
    ? { shown: items, folded: 0 }
    : { shown: [...active, ...(expanded ? finished : finished.slice(0, shownFinished))], folded }
}
