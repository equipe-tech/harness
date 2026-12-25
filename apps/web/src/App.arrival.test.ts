import { beforeAll, expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.arrival.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'inbox'],
})

const focused = (tag: string, text: string) =>
  `document.activeElement.localName === '${tag}' && document.activeElement.textContent === '${text}'`

const opened = (title: string) =>
  `document.querySelector('.sheet:not([hidden]) h1')?.textContent === '${title}'`

const complete = "document.querySelector('.triage [aria-label=Complete]:enabled')"

let page: Bun.WebView

beforeAll(async () => {
  page = await openPage({ width: 1280, height: 780 })

  await waitFor(page, "document.querySelector('.shortcut[aria-pressed]')", 30_000)
}, 60_000)

test('moves focus with each automatic advance but never out of a field the user moved to', async () => {
  expect(await waitFor(page, "document.querySelector('.shortcut[aria-pressed]')")).toBe(true)

  await page.evaluate("document.querySelector('.shortcut[aria-pressed]').click()")

  expect(await waitFor(page, "document.querySelector('[data-inbox-thread=Column]')")).toBe(true)

  await page.evaluate("document.querySelector('[data-inbox-thread=Column]').click()")

  expect(await waitFor(page, "document.querySelector('.question-field input')")).toBe(true)

  expect(await page.evaluate("document.querySelector('[data-arrival]')")).toBeNull()

  await page.evaluate("document.querySelector('.question-field input').focus()")

  await page.type('legacy_id')

  await page.press('Enter')

  expect(await waitFor(page, focused('p', 'Which layout?'))).toBe(true)

  await page.press('2')

  expect(
    await waitFor(
      page,
      "document.querySelector('[aria-checked=true]')?.textContent === 'Centered'",
    ),
  ).toBe(true)

  await page.evaluate("document.querySelector('.question-actions button:last-child').click()")

  expect(
    await waitFor(page, `${focused('h1', 'Notes')} && !!document.querySelector('message-field')`),
  ).toBe(true)

  await page.evaluate(`${complete}.click()`)

  await page.evaluate(`(() => {
    const field = document.createElement('input')
    field.id = 'elsewhere'
    document.body.append(field)
    field.focus()
    document.dispatchEvent(new Event('settle'))
  })()`)

  expect(await waitFor(page, `${opened('Schema')} && !!${complete}`)).toBe(true)

  expect(await page.evaluate('document.activeElement.id')).toBe('elsewhere')

  await page.evaluate(`${complete}.focus()`)

  await page.evaluate(`${complete}.click()`)

  await page.evaluate("document.dispatchEvent(new Event('settle'))")

  expect(await waitFor(page, focused('h1', 'Inbox'))).toBe(true)
})
