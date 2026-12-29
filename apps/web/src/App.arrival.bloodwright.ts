import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from './bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./App.arrival.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox'],
})

const focused = (tag: string, text: string) =>
  `document.activeElement.localName === '${tag}' && document.activeElement.textContent === '${text}'`

const settle = "document.dispatchEvent(new Event('settle'))"

test.use({ viewport: { width: 1280, height: 780 } })

test('moves focus with each automatic advance but never out of a field the user moved to', async ({
  page,
}) => {
  await open(page)

  await page.locator('.shortcut[aria-pressed]').click()

  await page.locator('[data-inbox-thread=Column]').click()

  const answer = page.locator('.question-field input')

  await answer.waitFor()

  expect(await page.locator('[data-arrival]').count()).toBe(0)

  await answer.type('legacy_id')

  await page.keyboard.press('Enter')

  await until(page, focused('p', 'Which layout?'))

  await page.keyboard.press('2')

  await expect(page.locator('[aria-checked=true]').first()).toHaveText(/^Centered$/)

  await page.locator('.question-actions button:last-child').click()

  await until(page, `${focused('h1', 'Notes')} && !!document.querySelector('message-field')`)

  const complete = page.locator('.triage [aria-label=Complete]:enabled')

  await complete.click()

  await page.evaluate(`(() => {
    const field = document.createElement('input')
    field.id = 'elsewhere'
    document.body.append(field)
    field.focus()
    ${settle}
  })()`)

  await expect(page.locator('.sheet:not([hidden]) h1').first()).toHaveText(/^Schema$/)

  await complete.waitFor()

  expect(await page.evaluate('document.activeElement.id')).toBe('elsewhere')

  await page.evaluate("document.querySelector('.triage [aria-label=Complete]:enabled').focus()")

  await complete.click()

  await page.evaluate(settle)

  await until(page, focused('h1', 'Inbox'))
})
