import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'
import { searchSettings } from './settings-search.ts'

const openPage = serveBrowserFixture(import.meta.resolve('../App.drop.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const openSettings = async (width = 1280) => {
  const page = await openPage({ width, height: 800 })

  const opener = `document.querySelector('.sidebar-footer [aria-label="Settings"]')`

  expect(await waitFor(page, `${opener} !== null`, 30_000)).toBe(true)

  await page.evaluate(`${opener}.click()`)

  expect(await waitFor(page, "document.querySelector('.settings-search input') !== null")).toBe(
    true,
  )

  return page
}

const find = async (page: Bun.WebView, query: string) => {
  await page.evaluate("document.querySelector('.settings-search input').focus()")

  await page.type(query)

  expect(await waitFor(page, "document.querySelector('.settings-match') !== null")).toBe(true)

  await page.press('Enter')
}

test('Enter opens the page of the first match and focuses the setting', async () => {
  const page = await openSettings()

  await find(page, 'mute')

  expect(await waitFor(page, "document.activeElement.id === 'completion-sound-select'")).toBe(true)

  expect(
    await page.evaluate(`[
      document.querySelector('.settings-title').textContent,
      document.querySelector('.settings-search input').value,
    ]`),
  ).toEqual(['Notifications', ''])
})

test('a second result on the same page takes the outline from the first', async () => {
  const page = await openSettings()

  const found =
    "[...document.querySelectorAll('[data-found] .settings-row-title')].map((title) => title.id)"

  await find(page, 'mute')

  expect(await waitFor(page, `${found}.includes('completion-sound')`)).toBe(true)

  await find(page, 'attention')

  expect(await waitFor(page, `${found}.includes('attention-only')`)).toBe(true)

  expect(await page.evaluate(found)).toEqual(['attention-only'])

  expect(await page.evaluate("document.getElementById('completion-sound') !== null")).toBe(true)
})

test.each([
  ['verbose', "document.activeElement.getAttribute('aria-label') === 'Summary'"],
  ['shell', "document.activeElement.textContent === 'Terminal'"],
])('%s moves the focus into the page on a narrow window', async (query, focused) => {
  const page = await openSettings(600)

  await page.evaluate("document.querySelector('.settings-header button').click()")

  expect(
    await waitFor(page, "document.querySelector('.settings-search input').checkVisibility()"),
  ).toBe(true)

  await find(page, query)

  expect(
    await waitFor(page, `${focused} && document.activeElement.closest('.settings-sheet') !== null`),
  ).toBe(true)
})

test.each(['Appearance', 'Chat', 'Notifications', 'Terminal'] as const)(
  'every %s match names a setting on that page',
  async (area) => {
    const page = await openSettings()

    await page.evaluate(`[...document.querySelectorAll('.settings-item')]
      .find(({ textContent }) => textContent === '${area}').click()`)

    expect(
      await waitFor(page, `document.querySelector('.settings-title').textContent === '${area}'`),
    ).toBe(true)

    const matches = searchSettings(area, { hidden: [], preview: false }).filter(
      (match) => match.area === area,
    )

    const settings = matches.filter(({ target }) => target !== null)

    const names = await page.evaluate(`${JSON.stringify(settings)}.map(({ target }) => {
      const element = document.getElementById(target)

      return (element?.labels?.[0] ?? element)?.textContent
    })`)

    expect(settings.length).toBeGreaterThan(3)

    expect(names).toEqual(settings.map(({ title }) => title))
  },
)
