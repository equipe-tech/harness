import { terminalCitationTextLimit } from '@harness/contracts/source-citation'
import type { Terminal } from '@xterm/xterm'

import { clampedExcerpt } from './file-excerpt.ts'
import type { Box } from './selection-placement.ts'

const comparedCells = 3000

export type TerminalSelection = {
  readonly text: string
  readonly startLine: number
  readonly endLine: number
  readonly bounds: Box
  readonly selection: Box
  readonly anchorLeft: number
  readonly releaseX: number | null
}

const withoutTrailingSpaces = (line: string) => {
  let end = line.length

  while (line[end - 1] === ' ') {
    end -= 1
  }

  return line.slice(0, end)
}

export const terminalExcerptText = (text: string) =>
  text
    .split(/\r?\n/u)
    .map(withoutTrailingSpaces)
    .join('\n')
    .replaceAll(/^\n+|\n+$/gu, '')

const hasText = (row: string) => withoutTrailingSpaces(row) !== ''

export const selectedTextLines = (startRow: number, rows: ReadonlyArray<string>) => {
  const first = rows.findIndex(hasText)
  const last = rows.findLastIndex(hasText)

  return {
    startLine: startRow + 1 + Math.max(0, first),
    endLine: startRow + 1 + Math.max(0, last),
  }
}

type Position = NonNullable<ReturnType<Terminal['getSelectionPosition']>>

const selectedRows = ({ buffer: { active } }: Terminal, { start, end }: Position) =>
  Array.from({ length: end.y - start.y + 1 }, (_, index) => {
    const row = start.y + index

    return (
      active
        .getLine(row)
        ?.translateToString(
          true,
          row === start.y ? start.x : 0,
          row === end.y ? end.x : undefined,
        ) ?? ''
    )
  })

const cellCount = ({ cols }: Terminal, position: Position | undefined) =>
  position === undefined ? 0 : (position.end.y - position.start.y + 1) * cols

const shownBox = (terminal: Terminal, screen: Element, { start, end }: Position) => {
  const bounds = screen.getBoundingClientRect()
  const top = Math.max(0, start.y - terminal.buffer.active.viewportY)
  const bottom = Math.min(terminal.rows, end.y - terminal.buffer.active.viewportY + 1)
  const width = bounds.width / terminal.cols
  const height = bounds.height / terminal.rows
  const single = start.y === end.y

  return bottom <= top || bounds.width === 0
    ? undefined
    : {
        bounds,
        selection: {
          left: single ? bounds.left + start.x * width : bounds.left,
          top: bounds.top + top * height,
          right: single ? bounds.left + end.x * width : bounds.right,
          bottom: bounds.top + bottom * height,
        },
      }
}

export const keepUnchangedSelection = (terminal: Terminal) => {
  let changes = 0

  terminal.onSelectionChange(() => {
    changes += 1
  })

  return () => {
    const cells = cellCount(terminal, terminal.getSelectionPosition())
    const text = cells > 0 && cells <= comparedCells ? terminal.getSelection() : undefined
    const before = changes

    return () => {
      if (cells > 0 && changes === before && terminal.getSelection() !== text) {
        terminal.clearSelection()
      }
    }
  }
}

export const watchTerminalSelection = (
  terminal: Terminal,
  container: HTMLElement,
  changed: (selection: TerminalSelection | null) => void,
) => {
  const document = container.ownerDocument
  const listening = new AbortController()
  const { signal } = listening
  let pressed = false
  let releaseX: number | null = null
  let text: string | undefined

  const hide = () => {
    if (text !== undefined) {
      text = undefined

      changed(null)
    }
  }

  const place = () => {
    const position = terminal.getSelectionPosition()
    const screen = container.querySelector('.xterm-screen')

    if (text === undefined || position === undefined || screen === null) {
      return
    }

    const box = shownBox(terminal, screen, position)

    changed(
      box
        ? {
            text,
            ...selectedTextLines(position.start.y, selectedRows(terminal, position)),
            ...box,
            anchorLeft: box.selection.left,
            releaseX,
          }
        : null,
    )
  }

  const read = () => {
    const selected = terminalExcerptText(terminal.getSelection())

    if (pressed || selected === '' || !container.contains(document.activeElement)) {
      hide()

      return
    }

    text = clampedExcerpt(selected, terminalCitationTextLimit)

    place()
  }

  container.addEventListener(
    'pointerdown',
    ({ button }) => {
      if (button === 0) {
        pressed = true

        hide()
      }
    },
    { capture: true, signal },
  )

  document.addEventListener(
    'mouseup',
    ({ button, clientX, detail }) => {
      if (button === 0 && pressed) {
        pressed = false

        releaseX = detail >= 2 ? null : clientX

        queueMicrotask(read)
      }
    },
    { capture: true, signal },
  )

  document.addEventListener('pointercancel', () => (pressed = false), { capture: true, signal })

  terminal.onSelectionChange(() => {
    if (!pressed) {
      read()
    }
  })

  terminal.onRender(place)

  return () => listening.abort()
}
