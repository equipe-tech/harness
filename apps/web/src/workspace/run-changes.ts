import type { ThreadId } from '@harness/contracts/ids'
import type { RunChange } from '@harness/contracts/run-changes'
import { Function } from 'effect'

import { groupPages } from './conversation-pages.ts'
import type { conversationPages, ConversationEntry } from './conversation-pages.ts'
import type { PullRequestPage } from './pull-request-page.ts'
import { isUserMessage, startsTurn } from './turns.ts'

type Pages = ReturnType<typeof conversationPages>

type Items = Pages['history']['items']

const noChanges: ReadonlyArray<RunChange> = []

const opensNextRun = (row: ConversationEntry) =>
  row._tag !== 'RunFold' &&
  row._tag !== 'RunChanges' &&
  row._tag !== 'ZenNotice' &&
  (startsTurn(row) || isUserMessage(row))

const pageOf = (items: Items, { sequence }: RunChange) => {
  const rows = items.flatMap(({ rows: own }, page) =>
    own.flatMap((row) => (row.sequence <= sequence ? [{ page, row }] : [])),
  )

  return (rows.findLast(({ row }) => !opensNextRun(row)) ?? rows.at(-1))?.page
}

const withRows = (items: Items, changes: ReadonlyMap<number, ReadonlyArray<RunChange>>, from = 0) =>
  items.map((page, index) => {
    const own = changes.get(from + index)

    return own === undefined
      ? page
      : {
          ...page,
          rows: [
            ...page.rows,
            ...own.map((change) => ({
              _tag: 'RunChanges' as const,
              sequence: change.sequence,
              change,
            })),
          ],
        }
  })

const placed = Function.memoize((changes: ReadonlyArray<RunChange>) =>
  Function.memoize((pages: Pages): Pages => {
    const { history, latest } = pages
    const items = [...history.items, ...latest.items]
    const rows = Map.groupBy(changes, (change) => pageOf(items, change) ?? -1)

    return {
      ...pages,
      history: groupPages(withRows(history.items, rows)),
      latest: groupPages(withRows(latest.items, rows, history.items.length)),
    }
  }),
)

export const withRunChanges = (pages: Pages, changes = noChanges) =>
  changes.length === 0 ? pages : placed(changes)(pages)

export const shownRun = ({ run }: PullRequestPage, id: ThreadId | undefined) =>
  run !== null && run.owner === id ? run : undefined
