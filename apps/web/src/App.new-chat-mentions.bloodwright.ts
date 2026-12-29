import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from './bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./App.new-chat-mentions.fixture.ts'))

const field = "document.querySelector('.new-chat message-field')"

test.use({ viewport: { width: 1200, height: 600 } })

test('renders New chat only for thread changes that a mention can show', async ({ page }) => {
  await open(page)

  const update = (thread: { readonly title: string; readonly status: string }) =>
    page.evaluate(
      `(document.body.dataset.thread = ${JSON.stringify(JSON.stringify(thread))}, document.dispatchEvent(new Event('thread')))`,
    )

  const sidebar = page.locator('#workspace-sidebar')

  await page
    .locator('button')
    .filter({ hasText: /^New chat/ })
    .first()
    .click()

  await expect(page.locator('.new-chat')).toContainText('main')

  await page.evaluate(`void (window.drawn = ${field}.mentionScope)`)

  await update({ title: 'Release plan', status: 'Running' })

  await expect(sidebar).toContainText('Running')

  expect(await page.evaluate(`${field}.mentionScope === drawn`)).toBe(true)

  await update({ title: 'Launch plan', status: 'Running' })

  await expect(sidebar).toContainText('Launch plan')

  await page.evaluate(`(() => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', '[[thread:plan]] ')
    ${field}.focus()
    ${field}.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })()`)

  await until(
    page,
    `${field}.querySelector('[contenteditable=false]')?.textContent === 'Launch plan'`,
  )

  for (const key of '@launch') {
    await page.keyboard.press(key)
  }

  const row = page.locator('.composer-drawer [role=option]').first()

  await expect(row).toContainText('Running')

  await update({ title: 'Launch plan', status: 'Failed' })

  await expect(row).toContainText('Failed')
})
