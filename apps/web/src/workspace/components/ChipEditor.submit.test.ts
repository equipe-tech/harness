import { beforeAll, expect, test } from 'bun:test'

import { waitFor } from './Conversation.window.test-utils.ts'

let fixture: string
let css: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./ChipEditor.submit.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing chip editor fixture bundle')
  }

  fixture = await bundle.text()

  const tokens = await Bun.file(new URL('../../tokens.css', import.meta.url)).text()

  const styles = await Bun.file(new URL('../../styles.css', import.meta.url)).text()

  css = encodeURIComponent(tokens + styles)
})

test('reveals a restored draft without taking focus or scrolling its parent', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 740 })

  await page.navigate(`data:text/html,<!doctype html><style>${css}</style><body data-long>
    <input><section style="height:160px;overflow:auto"><div style="height:320px"></div><main></main></section>`)

  await page.evaluate(`(() => {
    document.querySelector('input').focus()
    document.querySelector('section').scrollTop = 80
  })()`)

  await page.evaluate(`(() => { ${fixture} })()`)

  const restored = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    return {
      atEnd: field.scrollTop > 0 && field.scrollTop + field.clientHeight >= field.scrollHeight - 1,
      focused: document.activeElement.tagName,
      parentScroll: document.querySelector('section').scrollTop
    }
  })()`)

  expect(restored).toEqual({ atEnd: true, focused: 'INPUT', parentScroll: 80 })
})

test('preserves manual scroll when a mention disappears while the toolbar has focus', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 740 })

  await page.navigate(`data:text/html,<!doctype html><style>${css}</style><body data-long>`)

  await page.evaluate(`(() => { ${fixture} })()`)

  await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const button = document.querySelector('button[type=button]')
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
    document.dispatchEvent(new Event('selectionchange'))
    button.focus()
    field.scrollTop = 90
    button.click()
  })()`)

  expect(
    await waitFor(
      page,
      "document.querySelector('[role=textbox]').textContent.startsWith('Check  678')",
    ),
  ).toBe(true)

  const reading = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    return {
      toolbar: document.activeElement.textContent,
      scroll: field.scrollTop
    }
  })()`)

  expect(reading).toEqual({ toolbar: 'Remove mention', scroll: 90 })
})

test('undo reveals the earlier focus of a backward selection across multiple screens', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 740 })

  await page.navigate(`data:text/html,<!doctype html><style>${css}</style><body data-long>`)

  await page.evaluate(`(() => { ${fixture} })()`)

  const restored = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const text = field.lastChild.previousSibling
    const selection = getSelection()
    field.focus()
    selection.setBaseAndExtent(text, 222, text, 82)
    document.dispatchEvent(new Event('selectionchange'))
    field.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertText', data: 'x', bubbles: true, cancelable: true
    }))
    field.scrollTop = 0
    field.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'historyUndo', bubbles: true, cancelable: true
    }))
    const range = document.createRange()
    range.setStart(selection.focusNode, selection.focusOffset)
    const focus = range.getBoundingClientRect()
    const box = field.getBoundingClientRect()
    return {
      anchor: selection.anchorOffset,
      focus: selection.focusOffset,
      visible: focus.height > 0 && focus.top >= box.top + 12 && focus.bottom <= box.bottom - 8
    }
  })()`)

  expect(restored).toEqual({ anchor: 222, focus: 82, visible: true })
})

test('keeps the edited line visible across wrapping, blank lines and history', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 740 })

  await page.navigate(`data:text/html,<!doctype html><style>${css}</style><body>`)

  await page.evaluate(`(() => { ${fixture} })()`)

  const visibility = await page.evaluate(`(() => {
    const field = document.querySelector('[role=textbox]')
    const selection = getSelection()
    const edit = (inputType, data) => field.dispatchEvent(new InputEvent('beforeinput', {
      inputType, data, bubbles: true, cancelable: true
    }))
    const visible = rect => {
      const box = field.getBoundingClientRect()
      return rect.height > 0 && rect.top >= box.top + 12 && rect.bottom <= box.bottom - 8
    }
    const caretVisible = () => visible(selection.getRangeAt(0).getBoundingClientRect())
    field.focus()
    selection.selectAllChildren(field)
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'wrapped text '.repeat(100))
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }))
    const pasted = caretVisible()
    edit('insertLineBreak')
    const blank = visible(field.lastChild.getBoundingClientRect())
    edit('insertText', 'x')
    const typed = caretVisible()
    selection.collapse(field.firstChild, 100)
    document.dispatchEvent(new Event('selectionchange'))
    edit('insertLineBreak')
    const middle = caretVisible()
    field.scrollTop = field.scrollHeight
    edit('historyUndo')
    const undone = caretVisible()
    field.scrollTop = field.scrollHeight
    edit('historyRedo')
    return { pasted, blank, typed, middle, undone, redone: caretVisible() }
  })()`)

  expect(visibility).toEqual({
    pasted: true,
    blank: true,
    typed: true,
    middle: true,
    undone: true,
    redone: true,
  })
})

test.each(['h1', '[role=textbox]'])(
  'places an image dropped on %s at the text caret, not under the pointer',
  async (target) => {
    using server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('<!doctype html><title>Chip editor</title><body data-drop>', {
          headers: { 'content-type': 'text/html' },
        }),
    })

    await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

    await page.navigate(server.url.href)

    await page.evaluate(`(() => { ${fixture} })()`)

    const submission = await page.evaluate(`new Promise((resolve) => {
      document.addEventListener('submitted', ({ detail }) => resolve({
        focused,
        text: detail.message.text,
        mentions: detail.message.mentions.map(({ start, end, target }) => [start, end, target._tag])
      }), { once: true })
      const field = document.querySelector('[role=textbox]')
      field.focus()
      getSelection().setBaseAndExtent(field.firstChild, '${target}' === 'h1' ? 5 : 1, field.firstChild, 3)
      document.dispatchEvent(new Event('selectionchange'))
      field.blur()
      const box = field.getBoundingClientRect()
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['image'], 'shot.png', { type: 'image/png' }))
      document.querySelector('${target}').dispatchEvent(new DragEvent('drop', {
        dataTransfer, bubbles: true, cancelable: true, clientX: box.right - 2, clientY: box.bottom - 2
      }))
      const focused = document.activeElement === field
      document.querySelector('button[type=submit]').click()
    })`)

    expect(submission).toEqual({
      focused: true,
      text: 'Che shot.png ck @src/a.ts 678',
      mentions: [
        [4, 12, 'Image'],
        [16, 25, 'File'],
      ],
    })
  },
)

test.each([
  {
    action: 'Enter',
    submit:
      "field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))",
  },
  { action: 'Send', submit: "document.querySelector('button[type=submit]').click()" },
])(
  'includes the last edit and its mention when $action immediately follows input',
  async ({ submit }) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

    await page.navigate('data:text/html,<title>Chip editor</title>')

    await page.evaluate(`(() => { ${fixture} })()`)

    const submission = await page.evaluate(`new Promise((resolve) => {
      document.addEventListener('submitted', event => resolve(event.detail), { once: true })
      const field = document.querySelector('[role=textbox]')
      field.focus()
      getSelection().selectAllChildren(field)
      getSelection().collapseToEnd()
      field.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertText', data: '9', bubbles: true, cancelable: true
      }))
      ${submit}
    })`)

    expect(submission).toEqual({
      _tag: 'Submitted',
      message: {
        text: 'Check @src/a.ts 6789',
        mentions: [{ start: 6, end: 15, target: { _tag: 'File', path: 'src/a.ts' } }],
      },
      caret: { start: 20, end: 20 },
    })
  },
)
