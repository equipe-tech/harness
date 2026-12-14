import { expect, test } from 'bun:test'

import { mountCodeBlock } from './CodeBlock.browser.test-utils.ts'

test('wraps an overflowing highlighted token without horizontal scrolling', async () => {
  await using page = new Bun.WebView({ backend: 'chrome' })

  await mountCodeBlock(page, 160)

  const layout = () =>
    page.evaluate(`(() => {
      const pre = document.querySelector('pre')
      const token = pre.querySelector('.syntax-string')
      return {
        overflow: pre.scrollWidth > pre.clientWidth,
        multiline: token.getClientRects().length > 1
      }
    })()`)

  expect(await layout()).toEqual({ overflow: true, multiline: false })

  await page.click('[aria-label="Wrap lines"]')

  expect(await layout()).toEqual({ overflow: false, multiline: true })
})
