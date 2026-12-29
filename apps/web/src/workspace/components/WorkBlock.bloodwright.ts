import { expect, test } from 'bloodwright-core/runner'

import { fixturePage } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./WorkBlock.focus.fixture.ts'))

test.use({ viewport: { width: 360, height: 600 } })

test('moves focus from .work-steps-full to the work block when a single tool replaces its summary', async ({
  page,
}) => {
  await open(page, { body: '<body data-single>' })

  for (const key of ['Tab', 'Enter', 'Enter', 'Tab']) {
    await page.keyboard.press(key)
  }

  expect(await page.evaluate("document.activeElement.matches('.work-steps-full')")).toBe(true)

  await page.evaluate("document.querySelector('#close-work').click()")

  expect(await page.evaluate("document.activeElement.matches('.work:has(.work-single)')")).toBe(
    true,
  )
})

const liveCloses = [
  { keys: ['Enter'], focused: '.work-range', expected: '.work-summary', expanded: 'true' },
  { keys: [], focused: '.work-range', expected: '.work-summary', expanded: 'false' },
  { keys: ['Tab'], focused: '#close-work', expected: '#close-work', expanded: 'false' },
]

for (const { keys, focused, expected, expanded } of liveCloses) {
  test(`preserves focus on live close (${focused}, expanded: ${expanded})`, async ({ page }) => {
    await open(page)

    for (const key of ['Tab', 'Tab', ...keys]) {
      await page.keyboard.press(key)
    }

    expect(await page.evaluate(`document.activeElement.matches('${focused}')`)).toBe(true)

    await page.evaluate("document.querySelector('#close-work').click()")

    expect(await page.locator('.work-range').count()).toBe(0)

    expect(await page.locator('.work-summary').getAttribute('aria-expanded')).toBe(expanded)

    expect(await page.evaluate(`document.activeElement.matches('${expected}')`)).toBe(true)
  })
}
