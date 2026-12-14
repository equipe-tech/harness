import { expect, test } from 'bun:test'

import { mountCodeBlock } from './CodeBlock.browser.test-utils.ts'

test('keeps both controls fully inside a narrow code header', async () => {
  await using page = new Bun.WebView({ backend: 'chrome' })

  await mountCodeBlock(page, 76)

  const layout = await page.evaluate(`(() => {
    const header = document.querySelector('.code-block-header')
    const bounds = header.getBoundingClientRect()
    const visible = [...header.querySelectorAll('button')].map(button => {
      const rect = button.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 &&
        rect.left >= bounds.left && rect.right <= bounds.right &&
        rect.top >= bounds.top && rect.bottom <= bounds.bottom
    })
    return { width: bounds.width, visible }
  })()`)

  expect(layout).toEqual({ width: 76, visible: [true, true] })
})
