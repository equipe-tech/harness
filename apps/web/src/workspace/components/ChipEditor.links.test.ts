import { expect, test } from 'bun:test'

import { serveBrowserFixture } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ChipEditor.submit.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const command = 4

const textPoint = (page: Bun.WebView, text: string) =>
  page.evaluate<{ x: number; y: number }>(`(() => {
    const nodes = document.createTreeWalker(document.querySelector('message-field'), NodeFilter.SHOW_TEXT)
    const needle = ${JSON.stringify(text)}
    while (nodes.nextNode()) {
      const start = nodes.currentNode.data.indexOf(needle)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(nodes.currentNode, start)
      range.setEnd(nodes.currentNode, start + 1)
      const rect = range.getBoundingClientRect()
      return { x: rect.left + 1, y: rect.top + rect.height / 2 }
    }
    throw new Error('Missing text: ' + needle)
  })()`)

const clickText = async (page: Bun.WebView, text: string, press = 0, release = press) => {
  const point = await textPoint(page, text)

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      clickCount: 1,
      modifiers: type === 'mousePressed' ? press : release,
    })
  }
}

const selectDraft = async (page: Bun.WebView) => {
  const opened: Array<unknown> = []

  await page.cdp('Page.enable')

  page.addEventListener('Page.windowOpen', (event) => opened.push(event))

  await page.evaluate(`(() => {
    const field = document.querySelector('message-field')
    field.focus()
    getSelection().selectAllChildren(field)
  })()`)

  return { opened, origin: await page.evaluate<string>('location.origin') }
}

test('edits a wrapped URL normally and opens only the current destination on Command-click', async () => {
  const page = await openPage({ width: 360, height: 740 })

  const { opened, origin } = await selectDraft(page)

  await page.evaluate('getSelection().collapseToEnd()')

  await page.cdp('Input.insertText', {
    text: ` ${origin}/first (${origin}/path/to/report?q=1#notes).`,
  })

  await clickText(page, ').', command)

  await clickText(page, 'first', 0, command)

  await clickText(page, 'report')

  await page.cdp('Input.insertText', { text: 'new-' })

  await clickText(page, 'path', command)

  const afterCaret = await page.evaluate(`(() => {
    const range = getSelection().getRangeAt(0).cloneRange()
    range.setEndAfter(document.querySelector('message-field').lastChild)
    return { collapsed: getSelection().isCollapsed, suffix: range.toString() }
  })()`)

  expect(opened).toMatchObject([
    { data: { url: `${origin}/path/to/new-report?q=1#notes`, windowName: 'harness-composer' } },
  ])

  expect(afterCaret).toEqual({ collapsed: true, suffix: 'report?q=1#notes).' })
})

test('Ctrl-click on Linux opens the full standalone URL and keeps the caret at the start', async () => {
  const page = await openPage({ width: 380, height: 740 })

  await page.cdp('Network.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })

  await page.navigate(await page.evaluate<string>('location.href'))

  const { opened, origin } = await selectDraft(page)

  const draft = `${origin.toUpperCase()}/report?q=tag~`

  await page.cdp('Input.insertText', { text: draft })

  await page.evaluate(`(() => {
    getSelection().selectAllChildren(document.querySelector('message-field'))
    getSelection().collapseToStart()
  })()`)

  const { x, y } = await textPoint(page, 'report')

  const prevented = await page.evaluate(`(() => {
    const link = document.elementFromPoint(${x}, ${y})
    const fire = type => link.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, button: 0, ctrlKey: true
    }))
    const held = !fire('mousedown')
    fire('mouseup')
    fire('click')
    return held
  })()`)

  const selection = await page.evaluate(`(() => ({
    text: document.querySelector('message-field').textContent,
    collapsed: getSelection().isCollapsed,
    offset: getSelection().focusOffset
  }))()`)

  expect(prevented).toBe(true)
  expect(opened).toMatchObject([{ data: { url: `${origin}/report?q=tag~` } }])
  expect(selection).toEqual({ text: draft, collapsed: true, offset: 0 })
})
