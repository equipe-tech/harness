import { beforeAll, expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.new-chat-mentions.fixture.ts'))

const field = "document.querySelector('.new-chat message-field')"

const newChat =
  "[...document.querySelectorAll('button')].find((b) => b.textContent.startsWith('New chat'))"

let page: Bun.WebView

beforeAll(async () => {
  page = await openPage({ width: 1200 })

  await waitFor(page, newChat, 30_000)
}, 60_000)

test('renders New chat only for thread changes that a mention can show', async () => {
  const update = (thread: { readonly title: string; readonly status: string }) =>
    page.evaluate(
      `(document.body.dataset.thread = ${JSON.stringify(JSON.stringify(thread))}, document.dispatchEvent(new Event('thread')))`,
    )

  const listed = (text: string) =>
    waitFor(page, `document.querySelector('#workspace-sidebar')?.textContent.includes('${text}')`)

  await page.evaluate(`${newChat}.click()`)

  expect(
    await waitFor(page, "document.querySelector('.new-chat')?.textContent.includes('main')"),
  ).toBe(true)

  await page.evaluate(`void (window.drawn = ${field}.mentionScope)`)

  await update({ title: 'Release plan', status: 'Running' })

  expect(await listed('Running')).toBe(true)

  expect(await page.evaluate(`${field}.mentionScope === drawn`)).toBe(true)

  await update({ title: 'Launch plan', status: 'Running' })

  expect(await listed('Launch plan')).toBe(true)

  await page.evaluate(`(() => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', '[[thread:plan]] ')
    ${field}.focus()
    ${field}.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })()`)

  expect(
    await waitFor(
      page,
      `${field}.querySelector('[contenteditable=false]')?.textContent === 'Launch plan'`,
    ),
  ).toBe(true)

  await page.type('@launch')

  const row = "document.querySelector('.composer-drawer [role=option]')?.textContent"

  expect(await waitFor(page, `${row}?.includes('Running')`)).toBe(true)

  await update({ title: 'Launch plan', status: 'Failed' })

  expect(await waitFor(page, `${row}?.includes('Failed')`)).toBe(true)
})
