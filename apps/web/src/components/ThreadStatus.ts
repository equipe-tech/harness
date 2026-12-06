import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

type Status = ThreadSummary['status']

type Cell = { readonly x: number; readonly y: number; readonly threshold: number }

const bayer = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
]

const cells: ReadonlyArray<Cell> = bayer.flatMap((row, y) =>
  row.map((threshold, x) => ({ x, y, threshold })),
)

const runningLevels = [0, 4, 8, 12, 16, 12, 8, 4]
const restFrame = 4
const pitch = 3

const lit: Record<Status, (cell: Cell) => boolean> = {
  Running: ({ x, y, threshold }) =>
    threshold <
    (runningLevels[(restFrame - x - y + runningLevels.length) % runningLevels.length] ?? 0),
  Waiting: ({ threshold }) => threshold < 8,
  Done: () => true,
  Failed: ({ x, y }) => x === y || x + y === 3,
  Idle: () => false,
}

export const threadStatusCells = (status: Status) => cells.map(lit[status])

export const threadStatusLabel: Record<Status, string> = {
  Waiting: 'Waiting for you',
  Running: 'Running',
  Failed: 'Failed',
  Done: 'Done',
  Idle: 'Idle',
}

export const threadStatus = <M>(h: Html.H<M>, status: Status, label?: string) =>
  h.span
    .class('thread-status')
    .attrs({
      'data-status': status,
      role: label === undefined ? undefined : 'img',
      'aria-label': label,
      'aria-hidden': label === undefined ? 'true' : undefined,
    })
    .children(
      h.svg.attrs({ viewBox: '0 0 11 11', 'aria-hidden': 'true' }).children(
        cells.map((cell) =>
          h.rect
            .key(`${cell.x}:${cell.y}`)
            .class(
              lit[status](cell) && 'lit',
              `band-${Math.floor(cell.threshold / 4)}`,
              `lag-${cell.x + cell.y}`,
            )
            .attrs({
              x: String(cell.x * pitch),
              y: String(cell.y * pitch),
              width: '2',
              height: '2',
            }),
        ),
      ),
    )
