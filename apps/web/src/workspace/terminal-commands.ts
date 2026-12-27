import type { IMarker, Terminal } from '@xterm/xterm'

const promptLimit = 500

const firstWrittenLine = ({ buffer: { active } }: Terminal, from: number, to: number) => {
  for (let line = from; line < to; line++) {
    if (active.getLine(line)?.translateToString(true).trim()) {
      return line
    }
  }

  return from
}

const markCommand = (terminal: Terminal, marker: IMarker, height: number, code: number) => {
  const decoration = terminal.registerDecoration({ marker, height, width: 1 })

  decoration?.onRender((element) => {
    element.classList.add('terminal-command')

    element.dataset['result'] = code === 0 ? 'Succeeded' : 'Failed'

    element.title = code === 0 ? '' : `Exit code ${code}`
  })
}

export const trackCommands = (terminal: Terminal) => {
  const prompts: Array<IMarker> = []
  let running: { readonly marker: IMarker; readonly height: number } | undefined

  const cursorLine = () => terminal.buffer.active.baseY + terminal.buffer.active.cursorY

  const prompted = () => {
    const last = prompts.at(-1)

    if (last?.line === cursorLine()) {
      return
    }

    prompts.push(terminal.registerMarker(0))

    if (prompts.length > promptLimit) {
      prompts.shift()?.dispose()
    }
  }

  const started = () => {
    const prompt = prompts.at(-1)
    const end = cursorLine()

    if (prompt === undefined || prompt.line < 0 || prompt.line >= end) {
      return
    }

    const line = firstWrittenLine(terminal, prompt.line, end)

    running = { marker: terminal.registerMarker(line - end), height: end - line }
  }

  const finished = (code: number) => {
    if (running && Number.isInteger(code)) {
      markCommand(terminal, running.marker, running.height, code)
    }

    running = undefined
  }

  terminal.parser.registerOscHandler(133, (data) => {
    if (terminal.buffer.active.type === 'alternate') {
      return true
    }

    const [phase, code = ''] = data.split(';')

    if (phase === 'A') {
      prompted()
    } else if (phase === 'C') {
      started()
    } else if (phase === 'D') {
      finished(code === '' ? Number.NaN : Number(code))
    }

    return true
  })

  return {
    jump: (direction: 'Previous' | 'Next') => {
      const top = terminal.buffer.active.viewportY
      const lines = prompts.flatMap(({ line }) => (line < 0 ? [] : [line]))

      const target =
        direction === 'Previous'
          ? lines.findLast((line) => line < top)
          : lines.find((line) => line > top)

      if (target !== undefined) {
        terminal.scrollToLine(target)
      } else if (direction === 'Next') {
        terminal.scrollToBottom()
      }
    },
    reset: () => {
      prompts.length = 0

      running = undefined
    },
  }
}
