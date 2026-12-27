import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./TerminalPage.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
})

test('keeps the sample text in the preview and redraws it at the chosen size', async () => {
  const page = await openPage({ width: 900, height: 800 })

  const rows = "document.querySelector('.terminal-sample .xterm-rows')"

  const drawnAt = (size: string) =>
    waitFor(
      page,
      `${rows}?.textContent.includes('storefront') && getComputedStyle(${rows}).fontSize === '${size}'`,
    )

  expect(await drawnAt('12px')).toBe(true)

  await page.evaluate(`(() => {
    const range = document.querySelector('#terminal-fontSize')
    range.value = '18'
    range.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

  expect(await drawnAt('18px')).toBe(true)
})
