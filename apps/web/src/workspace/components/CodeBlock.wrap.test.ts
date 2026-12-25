import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./CodeBlock.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

test('wraps an overflowing highlighted token without horizontal scrolling', async () => {
  const page = await openPage({ body: '<body class="markdown" style="width:160px">' })

  expect(await waitFor(page, "document.querySelector('.syntax-string')")).toBe(true)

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
