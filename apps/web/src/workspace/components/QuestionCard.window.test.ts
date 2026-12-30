import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./QuestionCard.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

test('keeps the next question reachable by keyboard after Enter advances the form', async () => {
  const page = await openPage({ width: 360, height: 640 })

  const field = '[aria-label="Your own answer"]'

  expect(await waitFor(page, `document.querySelector('${field}') !== null`)).toBe(true)

  await page.click(field)

  await page.type('Once per invoice')

  await page.press('Enter')

  expect(
    await waitFor(page, `document.activeElement.textContent === 'Which cases need tests?'`),
  ).toBe(true)

  await page.press('2')

  expect(
    await waitFor(
      page,
      'document.querySelectorAll(\'[role="checkbox"]\')[1]?.ariaChecked === "true"',
    ),
  ).toBe(true)
})
