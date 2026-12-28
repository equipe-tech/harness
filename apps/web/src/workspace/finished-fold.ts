import { Schema } from 'effect'

export const FinishedList = Schema.Literals(['Workers', 'Commands', 'PullRequests', 'SideChats'])

export type FinishedList = typeof FinishedList.Type

const shownFinished = 3

export const foldRows = <A>(
  rows: ReadonlyArray<A>,
  expanded: boolean,
  focused: (row: A) => boolean,
) => {
  if (rows.length < shownFinished + 2) {
    return { shown: rows, folded: 0 }
  }

  const recent = rows.filter((row, index) => index < shownFinished || focused(row))

  return {
    shown: expanded ? rows : recent,
    folded: rows.length - (expanded ? shownFinished : recent.length),
  }
}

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

  const { shown, folded } = foldRows(finished, expanded, focused)

  return folded === 0 ? { shown: items, folded } : { shown: [...active, ...shown], folded }
}
