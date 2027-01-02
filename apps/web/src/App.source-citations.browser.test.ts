import { expect, test } from 'bun:test'

import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'
import { chips, field, named, requests, selectText } from './citations.test-utils.ts'

const openPage = serveBrowserFixture(
  import.meta.resolve('./App.source-citations.browser.fixture.ts'),
  {
    stylesheets: [
      'tokens',
      'styles',
      'lifecycle-views',
      'lifecycle-actions',
      'message-file',
      'terminal',
      'citations',
    ],
  },
)

const decodeRequests = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ _tag: Schema.Literal('Submit'), request: SubmitThreadInput })),
  ),
)

const file = "document.querySelector('.message-file-text')"
const citeFile = named('Cite selection')
const citeOutput = named('Cite terminal selection')
const details = "document.querySelector('.citation-details')"

const card = (index: number) =>
  `document.querySelectorAll('.message-user .citation-card')[${index}]`

const draft = `${field}.textContent.replaceAll('\\u200b', '').trim()`

const openThread = async () => {
  const page = await openPage({ width: 1280, height: 713 })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition, 8000)]).toEqual([condition, true])

  const click = async (target: string) => {
    await until(`${target} != null`)

    await page.evaluate(`${target}.click()`)
  }

  const press = async (key: string, modifiers = 0, code = key) => {
    const text = key === 'Enter' ? { text: '\r' } : {}

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, modifiers, ...text })

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers })
  }

  const mouse = (type: string, x: number, y: number) =>
    page.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 })

  const sent = async () => {
    await until(`(${requests})?.includes('Submit')`)

    return decodeRequests(await page.evaluate(requests)).map(({ request }) => request)
  }

  const openFile = async () => {
    await click("document.querySelector('.message-assistant .message-file-link')")

    await until(`${file} !== null`)
  }

  const select = async (text: string) => {
    await press('Shift')

    await page.evaluate(selectText(file, text))
  }

  const openTerminal = async () => {
    await click(named('Open the environment panel'))

    await click(
      "[...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Terminal')",
    )

    await until("document.querySelector('.terminal-screen .xterm-screen') !== null")

    await until("document.querySelector('.terminal-screen')?.textContent !== undefined")
  }

  const dragRows = async (from: number, to: number) => {
    const { left, top, row } = await page.evaluate<{ left: number; top: number; row: number }>(
      `(() => {
        const screen = document.querySelector('.xterm-screen')
        const box = screen.getBoundingClientRect()
        const row = document.querySelector('.xterm-helper-textarea').getBoundingClientRect().height
        return { left: box.left, top: box.top, row: row || 17 }
      })()`,
    )

    await mouse('mousePressed', left + 1, top + (from - 0.5) * row)

    await mouse('mouseMoved', left + 90, top + (to - 0.5) * row)

    await mouse('mouseReleased', left + 90, top + (to - 0.5) * row)
  }

  await until(`${field} !== null`)

  return { page, until, click, press, select, sent, openFile, openTerminal, dragRows }
}

test('part of a line in an open file becomes a chip for the whole line and is sent with its text', async () => {
  const { page, until, click, press, select, sent, openFile } = await openThread()

  await openFile()

  await select('base')

  await click(citeFile)

  await until(`${file} === null && document.activeElement === ${field}`)

  expect(await page.evaluate(`JSON.stringify(${chips})`)).toBe('["config.ts L4"]')

  await press('Enter')

  const [request] = await sent()

  expect(request?.mentions).toEqual([
    {
      start: 0,
      end: 12,
      target: {
        _tag: 'FileCitation',
        citation: { path: 'src/config.ts', startLine: 4, endLine: 4, text: "  base: '/'," },
      },
    },
  ])
})

test('a comment on lines keeps the file open, and Escape closes only the comment', async () => {
  const { page, until, click, press, select, openFile } = await openThread()

  const comment = "document.querySelector('.file-comment textarea')"

  await openFile()

  await select('server')

  await click(named('Comment on selection'))

  await until(`document.activeElement === ${comment}`)

  await press('Escape')

  await until(`${comment} === null`)

  expect(await page.evaluate(`${file} !== null`)).toBe(true)

  await select('server')

  await click(named('Comment on selection'))

  await until(`document.activeElement === ${comment}`)

  await page.cdp('Input.insertText', { text: 'Why this port?' })

  await press('Enter', 2)

  await until(`${comment} === null`)

  expect(await page.evaluate(`${file} !== null`)).toBe(true)

  await until(`${draft} === 'config.ts L5'`)

  expect(await page.evaluate(`${field}.querySelector('.citation-chip-comment') !== null`)).toBe(
    true,
  )
})

test('lines of a file opened from a side chat are cited in the side chat', async () => {
  const { page, until, click, select } = await openThread()

  const sideField = 'document.querySelector(\'message-field[aria-label="Side chat message"]\')'

  await click(named('Open the environment panel'))

  await click(named('Side chats'))

  await click(named('Where is the base path?'))

  await click("document.querySelector('.side-chat .message-assistant .message-file-link')")

  await until(`${file} !== null`)

  await select('base')

  await click(citeFile)

  await until(`${file} === null && document.activeElement === ${sideField}`)

  expect(await page.evaluate(`${sideField}.textContent.includes('config.ts L4')`)).toBe(true)

  expect(await page.evaluate(draft)).toBe('')
})

test('terminal output is cited as it was, survives a clear, and stays in the draft of a failed send', async () => {
  const { page, until, click, press, sent, openTerminal, dragRows } = await openThread()

  await openTerminal()

  await page.evaluate("document.dispatchEvent(new Event('refuse'))")

  await dragRows(2, 3)

  await click(citeOutput)

  await until(`document.activeElement === ${field} && ${draft} === 'Terminal 1 lines 2-3'`)

  await page.evaluate(
    String.raw`document.dispatchEvent(new CustomEvent('output', { detail: '\u001b[2J\u001b[3J\u001b[H' }))`,
  )

  await click(`${field}.querySelector('.citation-chip-source')`)

  await until(`${details}?.querySelector('pre').textContent === '2 pass\\n1 fail'`)

  await press('Escape')

  await until(`${details} === null`)

  await page.evaluate(`${field}.focus()`)

  await press('Enter')

  await sent()

  await until(`${draft} === 'Terminal 1 lines 2-3' && ${named('Retry')} !== undefined`)

  await page.evaluate("document.dispatchEvent(new Event('accept'))")

  await click(named('Retry'))

  await until(`${draft} === ''`)

  const [first, second] = await sent()

  expect(second).toEqual(first)

  expect(second?.mentions?.[0]?.target).toEqual({
    _tag: 'TerminalCitation',
    citation: {
      terminal: 'first',
      name: 'Terminal 1',
      startLine: 2,
      endLine: 3,
      text: '2 pass\n1 fail',
    },
  })
})

test('a sent citation opens the file at its lines, or says that they changed and shows the saved text', async () => {
  const { page, until, click, press } = await openThread()

  await click(card(0))

  await until("document.querySelector('.message-file-text mark') !== null")

  expect(await page.evaluate("document.querySelector('.message-file-text mark').textContent")).toBe(
    "export default defineConfig({\n  base: '/',\n",
  )

  await press('Escape')

  await until(`${file} === null`)

  await click(card(1))

  await until("document.querySelector('.message-file-changed') !== null")

  expect(await page.evaluate("document.querySelector('.message-file-cited pre').textContent")).toBe(
    'const old = 1',
  )

  await press('Escape')

  await until(`${file} === null`)

  await click("document.querySelector('.message-user .terminal-citation')")

  await until(
    `${details}?.querySelector('pre').textContent === '$ bun run build\\nerror: missing base'`,
  )
})
