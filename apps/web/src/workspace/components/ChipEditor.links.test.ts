import { expect, test } from 'bun:test'

import { serveBrowserFixture } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ChipEditor.submit.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const command = 4

const clickText = async (page: Bun.WebView, text: string, modifiers = 0) => {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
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

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      clickCount: 1,
      modifiers,
    })
  }
}

test('edits a wrapped URL normally and opens only the current destination on Command-click', async () => {
  const page = await openPage({ width: 360, height: 740 })

  const origin = await page.evaluate<string>('location.origin')

  const opened: Array<unknown> = []

  await page.cdp('Page.enable')

  page.addEventListener('Page.windowOpen', (event) => opened.push(event))

  await page.evaluate(`(() => {
    const field = document.querySelector('message-field')
    field.focus()
    getSelection().selectAllChildren(field)
    getSelection().collapseToEnd()
  })()`)

  await page.cdp('Input.insertText', {
    text: ` ${origin}/first (${origin}/path/to/report?q=1#notes).`,
  })

  await clickText(page, ').', command)

  await clickText(page, 'report')

  await page.cdp('Input.insertText', { text: 'new-' })

  await clickText(page, 'path', command)

  const afterCaret = await page.evaluate(`(() => {
    const range = getSelection().getRangeAt(0).cloneRange()
    range.setEndAfter(document.querySelector('message-field').lastChild)
    return range.toString()
  })()`)

  expect(opened).toMatchObject([{ data: { url: `${origin}/path/to/new-report?q=1#notes` } }])
  expect(afterCaret).toBe('report?q=1#notes).')
})
