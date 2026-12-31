import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./RoomComposer.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'room-composer'],
})

const field = 'document.querySelector(\'[role=textbox][aria-label="Room post"]\')'

test('Enter includes the last edit, but not during composition', async () => {
  const page = await openPage({ width: 360, height: 740 })

  expect(await waitFor(page, field)).toBe(true)

  await page.evaluate(`(() => {
    const editor = ${field}
    editor.focus()
    const edit = data => editor.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertText', bubbles: true, cancelable: true, data
    }))
    const enter = isComposing => editor.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', isComposing, bubbles: true, cancelable: true
    }))
    edit('Fix')
    enter(true)
    edit('ed')
    enter(false)
  })()`)

  expect(
    await waitFor(
      page,
      `document.querySelector('output').textContent && ${field}.hasAttribute('data-empty')`,
    ),
  ).toBe(true)

  expect(
    await page.evaluate(`[
    document.querySelector('output').textContent,
    document.activeElement === ${field},
    ${field}.hasAttribute('data-empty')
  ]`),
  ).toEqual(['Fixed', true, true])
})

test('typing in the same task after Enter starts a fresh field and leaves the caret at its end', async () => {
  const page = await openPage({ width: 360, height: 740 })

  expect(await waitFor(page, field)).toBe(true)

  await page.evaluate(`(() => {
    const editor = ${field}
    const type = data => editor.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertText', bubbles: true, cancelable: true, data
    }))
    editor.focus()
    type('Hi')
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    type('Next')
  })()`)

  expect(await waitFor(page, "document.querySelector('output').textContent")).toBe(true)

  expect(
    await page.evaluate(`(() => {
    const editor = ${field}
    const selection = getSelection()
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.setEnd(selection.focusNode, selection.focusOffset)
    return [document.querySelector('output').textContent, editor.textContent, range.toString()]
  })()`),
  ).toEqual(['Hi', 'Next', 'Next'])
})

test('the member picker keeps the send button and recipient line reachable above a narrow dock edge', async () => {
  const page = await openPage({
    width: 360,
    height: 740,
    head: `<style>
    main { display:grid; height:100dvh; grid-template-rows:110px 45dvh minmax(160px,1fr) auto; }
    .room-compose { grid-row:4; }
    output { display:none; }
  </style>`,
  })

  expect(await waitFor(page, field)).toBe(true)

  await page.evaluate(`(() => {
    const editor = ${field}
    editor.focus()
    editor.dispatchEvent(new InputEvent('beforeinput', {
      inputType: 'insertText', bubbles: true, cancelable: true, data: '@'
    }))
  })()`)

  expect(await waitFor(page, "document.querySelector('[role=listbox]')")).toBe(true)

  expect(
    await page.evaluate(`(() => {
    const editor = ${field}
    const line = document.getElementById(editor.getAttribute('aria-describedby'))
    return {
      targets: Array.from(document.querySelectorAll('[role=option]'), o => o.textContent),
      visible: line.getBoundingClientRect().bottom <= innerHeight &&
        document.querySelector('button[type=submit]').getBoundingClientRect().bottom <= innerHeight,
      fits: document.querySelector('main').scrollWidth <= innerWidth,
    }
  })()`),
  ).toEqual({ targets: ['APIIdle', 'WebIdle'], visible: true, fits: true })
})

test.each([
  { text: 'x'.repeat(10_001), kept: 10_000, after: 9999 },
  { text: 'x'.repeat(9999) + '😀', kept: 9999, after: 9998 },
])(
  'a paste cut at $kept warns until the next uncut edit without replacing the room limit',
  async ({ text, kept, after }) => {
    const page = await openPage({ width: 360, height: 740 })

    expect(await waitFor(page, field)).toBe(true)

    const notice = "document.querySelector('[role=alert]')?.textContent"

    await page.evaluate(`(() => {
      const editor = ${field}
      editor.focus()
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', ${JSON.stringify(text)})
      editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    })()`)

    expect(await waitFor(page, `${field}.textContent.length === ${kept} && !!${notice}`)).toBe(true)

    expect(await page.evaluate(notice)).toContain('Text beyond that is not added.')

    await page.press('Backspace')

    expect(await waitFor(page, `${field}.textContent.length === ${after}`)).toBe(true)

    expect(await page.evaluate(notice)).toBe('Shorten the post to 2,000 characters.')
  },
)
