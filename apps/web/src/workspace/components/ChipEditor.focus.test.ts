import { expect, test } from 'bun:test'

import { browserFixture, waitFor } from '../../browser.test-utils.ts'

test('takes the focus once when asked and leaves it alone across the retained editor', async () => {
  const fixture = await browserFixture(import.meta.resolve('./ChipEditor.focus.fixture.ts'))

  await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

  await page.navigate('data:text/html,<title>Composer focus</title>')

  await page.evaluate(`(() => { ${fixture} })()`)

  await page.evaluate("document.querySelector('input').focus()")

  await page.evaluate("document.querySelector('#request').click()")

  expect(await waitFor(page, "document.activeElement.getAttribute('role') === 'textbox'")).toBe(
    true,
  )

  for (const shown of ['Retained', 'Live']) {
    await page.evaluate("document.querySelector('input').focus()")

    await page.evaluate("document.querySelector('#swap').click()")

    expect(await waitFor(page, `document.querySelector('#swap').textContent === '${shown}'`)).toBe(
      true,
    )
  }

  expect(await page.evaluate('document.activeElement.tagName')).toBe('INPUT')
})
