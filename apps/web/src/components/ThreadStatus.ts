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

const runningCell = ({ x, y, threshold }: Cell, frame: number) =>
  threshold < (runningLevels[(frame - x - y + runningLevels.length) % runningLevels.length] ?? 0)

const runningFrames = runningLevels
  .flatMap((_, frame) =>
    cells.flatMap((cell) =>
      runningCell(cell, frame) ? [`M${cell.x * pitch} ${frame * 11 + cell.y * pitch}h2v2h-2z`] : [],
    ),
  )
  .join('')

const lit: Record<Status, (cell: Cell) => boolean> = {
  Running: (cell) => runningCell(cell, restFrame),
  Waiting: ({ threshold }) => threshold < 8,
  Done: () => true,
  Failed: ({ x, y }) => x === y || x + y === 3,
  Idle: () => false,
}

export const threadStatusLabel: Record<Status, string> = {
  Waiting: 'Waiting for you',
  Running: 'Running',
  Failed: 'Failed',
  Done: 'Done',
  Idle: 'Idle',
}

export const threadStatus = <M>(h: Html.H<M>, status: Status) =>
  h.span
    .class('thread-status')
    .attrs({ 'data-status': status, 'aria-hidden': 'true' })
    .children(
      h.svg.attr('viewBox', '0 0 11 11').children(
        cells.map((cell) =>
          h.rect
            .key(`${cell.x}:${cell.y}`)
            .class(lit[status](cell) && 'lit')
            .attrs({
              x: String(cell.x * pitch),
              y: String(cell.y * pitch),
              width: '2',
              height: '2',
            }),
        ),
        status === 'Running' && h.path.attr('d', runningFrames),
      ),
    )
