import { expect, test } from 'bun:test'

import { serveBrowserFixture } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./WorkBlock.focus.fixture.ts'))

test('moves focus from .work-steps-full to the work block when a single tool replaces its summary', async () => {
  const page = await openPage({
    width: 360,
    head: '<title>Single tool focus</title>',
    body: '<body data-single>',
  })

  for (const key of ['Tab', 'Enter', 'Enter', 'Tab']) {
    await page.press(key)
  }

  expect(await page.evaluate("document.activeElement.matches('.work-steps-full')")).toBe(true)

  await page.evaluate("window.images = document.querySelector('.viewed-images')")

  await page.evaluate("document.querySelector('#close-work').click()")

  expect(await page.evaluate("document.activeElement.matches('.work:has(.work-single)')")).toBe(
    true,
  )

  expect(
    await page.evaluate(
      "window.images !== null && document.querySelector('.work-head > .viewed-images') === window.images",
    ),
  ).toBe(true)
})

test.each([
  { keys: ['Enter'], focused: '.work-range', expected: '.work-summary', expanded: 'true' },
  { keys: [], focused: '.work-range', expected: '.work-summary', expanded: 'false' },
  { keys: ['Tab'], focused: '#close-work', expected: '#close-work', expanded: 'false' },
])(
  'preserves focus on live close ($focused, expanded: $expanded)',
  async ({ keys, focused, expected, expanded }) => {
    const page = await openPage({ width: 360, head: '<title>Work range focus</title>' })

    for (const key of ['Tab', 'Tab', ...keys]) {
      await page.press(key)
    }

    expect(await page.evaluate(`document.activeElement.matches('${focused}')`)).toBe(true)

    await page.evaluate("document.querySelector('#close-work').click()")

    expect(await page.evaluate("document.querySelector('.work-range')")).toBeNull()

    expect(
      await page.evaluate("document.querySelector('.work-summary').getAttribute('aria-expanded')"),
    ).toBe(expanded)

    expect(await page.evaluate(`document.activeElement.matches('${expected}')`)).toBe(true)
  },
)
