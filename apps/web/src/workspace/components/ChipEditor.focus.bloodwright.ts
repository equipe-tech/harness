import { expect, test } from 'bloodwright-core/runner'

import { bundleUrl, until } from '../../bloodwright.test-utils.ts'

test.use({ viewport: { width: 360, height: 600 } })

test('takes the focus once when asked and leaves it alone across the retained editor', async ({
  page,
}) => {
  const fixture = await fetch(bundleUrl(import.meta.resolve('./ChipEditor.focus.fixture.ts')))

  await page.goto('data:text/html,<title>Composer focus</title>')

  await page.evaluate(`(() => { ${await fixture.text()} })()`)

  await page.evaluate("document.querySelector('input').focus()")

  await page.evaluate("document.querySelector('#request').click()")

  await until(page, "document.activeElement.getAttribute('role') === 'textbox'")

  for (const shown of ['Retained', 'Live']) {
    await page.evaluate("document.querySelector('input').focus()")

    await page.evaluate("document.querySelector('#swap').click()")

    await expect(page.locator('#swap')).toHaveText(shown)
  }

  expect(await page.evaluate('document.activeElement.tagName')).toBe('INPUT')
})
