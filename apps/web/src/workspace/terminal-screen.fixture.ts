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

const start = async () => {
  const open = await loadTerminalScreen()

  const screen = open(container, defaultTerminal, {
    typed: (data) => {
      typed.push(data)

      body.dataset['typed'] = JSON.stringify(typed)
    },
    resized: ({ cols }) => {
      body.dataset['cols'] = String(cols)
    },
  })

  body.dataset['sized'] = body.dataset['cols']

  await screen.show({
    _tag: 'Snapshot',
    output: 'replayed\u001B[6n\u001B[c\u001B]11;?\u0007',
  })

  body.dataset['replayed'] = JSON.stringify(typed)

  await screen.show({ _tag: 'Output', output: '\u001B[6n' })

  document.addEventListener('restyle', () => {
    body.dataset['before'] = body.dataset['cols']

    screen.restyle({ ...defaultTerminal, theme: 'Dracula', fontSize: 20 })
  })
}

document.addEventListener('start', () => void start(), { once: true })

document.dispatchEvent(new Event('start'))
