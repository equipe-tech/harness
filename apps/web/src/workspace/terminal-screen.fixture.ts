import { defaultTerminal } from '../settings/terminal-preferences.ts'
import { loadTerminalScreen } from './terminal-screen.ts'

const { body } = document

if (body.hasAttribute('data-without-webgl')) {
  Object.defineProperty(WebGL2RenderingContext.prototype, 'getParameter', {
    value: () => {
      throw new Error('WebGL is not available.')
    },
  })
}

const container = document.createElement('div')
const typed: Array<string> = []

container.className = 'terminal-screen'

body.append(container)

const finished = (code: number) => `\u001B]133;D;${code}\u0007`

const start = async () => {
  const open = await loadTerminalScreen()

  const screen = open(container, defaultTerminal, {
    typed: (data) => {
      typed.push(data)

      body.dataset['typed'] = JSON.stringify(typed)
    },
    resized: ({ cols }) => {
      body.dataset['cols'] = String(cols)

      body.dataset['resizes'] = String(Number(body.dataset['resizes'] ?? 0) + 1)
    },
    searched: () => undefined,
    matched: ({ index, count }) => {
      body.dataset['matches'] = `${index}/${count}`
    },
    openedFile: ({ path, line, column }) => {
      body.dataset['file'] = `${path}|${line}|${column}`
    },
    selected: (selection) => {
      body.dataset['selection'] = JSON.stringify(
        selection && [selection.text, selection.startLine, selection.endLine],
      )
    },
  })

  body.dataset['sized'] = body.dataset['cols']

  await screen.show({
    _tag: 'Snapshot',
    output: '\u001B[91mreplayed\u001B[0m\u001B[6n\u001B[c\u001B]11;?\u0007',
  })

  body.dataset['replayed'] = JSON.stringify(typed)

  await screen.show({ _tag: 'Output', output: '\u001B[6n' })

  document.addEventListener('commands', () => {
    const prompt = '\u001B]133;A\u0007\r\n~/app\r\n> \u001B]133;B\u0007'
    const output = '\u001B]133;C\u0007'

    void screen.show({
      _tag: 'Snapshot',
      output: `${prompt}ok\r\n${output}${finished(0)}${prompt}tsc\r\n${output}\u001B]7;file://host/work/app\u0007src/cart.ts:12:5 error\r\n${finished(2)}${prompt}`,
    })
  })

  document.addEventListener('output', (event) => {
    if ('detail' in event) {
      void screen.show({ _tag: 'Snapshot', output: String(event.detail) })
    }
  })

  document.addEventListener('find', () => {
    screen.find({ query: 'app', direction: 'Next', step: 0 })
  })

  document.addEventListener('append', (event) => {
    if ('detail' in event) {
      void screen.show({ _tag: 'Output', output: String(event.detail) }).then(() => {
        body.dataset['appended'] = String(Number(body.dataset['appended'] ?? 0) + 1)
      })
    }
  })

  document.addEventListener('recolor', () => {
    document.documentElement.dataset['theme'] = 'system'

    screen.restyle({ ...defaultTerminal, theme: 'Catppuccin' })
  })

  document.addEventListener('restyle', () => {
    body.dataset['before'] = body.dataset['cols']

    screen.restyle({ ...defaultTerminal, theme: 'Dracula', fontSize: 20 })
  })
}

document.addEventListener('start', () => void start(), { once: true })

document.dispatchEvent(new Event('start'))
