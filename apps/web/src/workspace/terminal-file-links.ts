import type { IBufferLine, ILink, IMarker, Terminal } from '@xterm/xterm'

import { messageFileTarget, proseFilePattern } from './message-file-target.ts'

type FileTarget = NonNullable<ReturnType<typeof messageFileTarget>>

type Cell = { readonly x: number; readonly y: number }

const longestPath = 1024
const directoryLimit = 500

const reportedDirectory = (data: string) => {
  const url = URL.parse(data)

  if (url?.protocol !== 'file:') {
    return
  }

  try {
    return decodeURIComponent(url.pathname)
  } catch {
    return
  }
}

const appendCells = (line: IBufferLine, y: number, cells: Array<Cell>) => {
  let text = ''

  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x)

    if (cell && cell.getWidth() > 0) {
      const chars = cell.getChars() || ' '

      text += chars

      for (let unit = 0; unit < chars.length; unit++) {
        cells.push({ x: x + 1, y })
      }
    }
  }

  return text
}

const wrappedText = ({ cols, buffer: { active } }: Terminal, row: number) => {
  const wraps = (index: number) => active.getLine(index)?.isWrapped === true
  const reach = Math.ceil(longestPath / cols) + 1
  const cells: Array<Cell> = []
  let first = row
  let last = row
  let text = ''

  while (first > row - reach && wraps(first - 1)) {
    first--
  }

  while (last < row + reach && wraps(last)) {
    last++
  }

  for (let y = first; y <= last; y++) {
    const line = active.getLine(y - 1)

    if (line) {
      text += appendCells(line, y, cells)
    }
  }

  return {
    text,
    cells,
    cutStart: wraps(first - 1),
    cutEnd: wraps(last),
  }
}

const printedPaths = ({ text, cutStart, cutEnd }: ReturnType<typeof wrappedText>) =>
  Array.from(text.matchAll(/\S+/gu)).flatMap(({ 0: word, index }) => {
    const cut = (cutStart && index === 0) || (cutEnd && index + word.length === text.length)

    return cut || word.length > longestPath
      ? []
      : Array.from(word.matchAll(proseFilePattern), (match) => ({
          path: match[0],
          start: index + match.index,
        }))
  })

export const resolvedPath = (path: string, directory: string | undefined) => {
  if (path.startsWith('/')) {
    return path
  }

  const parts = directory === undefined ? [] : directory.split('/').filter(Boolean)

  for (const part of path.split('/')) {
    if (part === '..') {
      parts.pop()
    } else if (part !== '.' && part !== '') {
      parts.push(part)
    }
  }

  return `${directory === undefined ? '' : '/'}${parts.join('/')}`
}

const trackDirectories = (terminal: Terminal) => {
  const directories: Array<{ readonly marker: IMarker; readonly path: string }> = []

  terminal.parser.registerOscHandler(7, (data) => {
    const path = reportedDirectory(data)

    if (
      path === undefined ||
      path === directories.at(-1)?.path ||
      terminal.buffer.active.type === 'alternate'
    ) {
      return true
    }

    directories.push({ marker: terminal.registerMarker(0), path })

    if (directories.length > directoryLimit) {
      directories.shift()?.marker.dispose()
    }

    return true
  })

  return {
    at: (row: number) =>
      terminal.buffer.active.type === 'alternate'
        ? directories.at(-1)?.path
        : directories.findLast(({ marker }) => marker.line < row)?.path,
    reset: () => {
      directories.length = 0
    },
  }
}

export const linkFiles = (terminal: Terminal, opened: (target: FileTarget) => void) => {
  const directories = trackDirectories(terminal)

  terminal.registerLinkProvider({
    provideLinks: (row, found) => {
      const printed = wrappedText(terminal, row)

      const links = printedPaths(printed).flatMap(({ path, start: from }): ReadonlyArray<ILink> => {
        const target = messageFileTarget(path)
        const start = printed.cells[from]
        const end = printed.cells[from + path.length - 1]

        return target && start && end && start.y <= row && end.y >= row
          ? [
              {
                text: path,
                range: { start, end },
                activate: () => {
                  opened({ ...target, path: resolvedPath(target.path, directories.at(start.y)) })
                },
              },
            ]
          : []
      })

      found(links)
    },
  })

  return { reset: directories.reset }
}
