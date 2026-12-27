import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

type Status = ThreadSummary['status']

type Cell = { readonly x: number; readonly y: number; readonly threshold: number }

const bayer = [
  [0, 7, 3],
  [6, 5, 2],
  [4, 1, 8],
]

const cells: ReadonlyArray<Cell> = bayer.flatMap((row, y) =>
  row.map((threshold, x) => ({ x, y, threshold })),
)

const runningLevels = [0, 2, 5, 7, 9, 7, 5, 2]
const restFrame = 4
const pitch = 4

const runningCell = ({ x, y, threshold }: Cell, frame: number) =>
  threshold < (runningLevels[(frame - x - y + runningLevels.length) % runningLevels.length] ?? 0)

const runningFrames = runningLevels
  .flatMap((_, frame) =>
    cells.flatMap((cell) =>
      runningCell(cell, frame) ? [`M${cell.x * pitch} ${frame * 11 + cell.y * pitch}h3v3h-3z`] : [],
    ),
  )
  .join('')

const lit: Record<Status, (cell: Cell) => boolean> = {
  Running: (cell) => runningCell(cell, restFrame),
  Waiting: ({ x, y }) => (x + y) % 2 === 1,
  Done: () => true,
  Failed: ({ x, y }) => (x + y) % 2 === 0,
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
              width: '3',
              height: '3',
            }),
        ),
        status === 'Running' && h.path.attr('d', runningFrames),
      ),
    )
