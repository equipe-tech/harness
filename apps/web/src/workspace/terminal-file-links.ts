import type { IBufferLine, ILink, Terminal } from '@xterm/xterm'

import { messageFileTarget, proseFilePattern } from './message-file-target.ts'

type FileTarget = NonNullable<ReturnType<typeof messageFileTarget>>

type Cell = { readonly x: number; readonly y: number }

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

const wrappedText = ({ buffer: { active } }: Terminal, row: number) => {
  const cells: Array<Cell> = []
  let first = row
  let text = ''

  while (active.getLine(first - 1)?.isWrapped) {
    first--
  }

  for (let y = first; y === first || active.getLine(y - 1)?.isWrapped; y++) {
    const line = active.getLine(y - 1)

    if (!line) {
      break
    }

    text += appendCells(line, y, cells)
  }

  return { text, cells }
}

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

export const linkFiles = (terminal: Terminal, opened: (target: FileTarget) => void) => {
  let directory: string | undefined

  terminal.parser.registerOscHandler(7, (data) => {
    const url = URL.parse(data)

    if (url?.protocol === 'file:') {
      try {
        directory = decodeURIComponent(url.pathname)
      } catch {
        directory = undefined
      }
    }

    return true
  })

  terminal.registerLinkProvider({
    provideLinks: (row, found) => {
      const { text, cells } = wrappedText(terminal, row)

      const links = Array.from(text.matchAll(proseFilePattern)).flatMap(
        ({ 0: matched, index }): ReadonlyArray<ILink> => {
          const target = messageFileTarget(matched)
          const start = cells[index]
          const end = cells[index + matched.length - 1]

          return target && start && end
            ? [
                {
                  text: matched,
                  range: { start, end },
                  activate: () => {
                    opened({ ...target, path: resolvedPath(target.path, directory) })
                  },
                },
              ]
            : []
        },
      )

      found(links)
    },
  })
}
