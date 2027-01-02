import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./CodeBlock.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

test.use({ viewport: { width: 800, height: 600 } })

test('wraps an overflowing highlighted token without horizontal scrolling', async ({ page }) => {
  await open(page, { body: '<body class="markdown" style="width:160px">' })

  await until(page, "document.querySelector('.syntax-string')")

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

  await page.getByRole('button', { name: 'Wrap lines', exact: true }).click()

  expect(await layout()).toEqual({ overflow: false, multiline: true })
})
