import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'
import { searchSettings } from './settings-search.ts'

const openPage = serveBrowserFixture(import.meta.resolve('../App.drop.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const openSettings = async () => {
  const page = await openPage({ width: 1280, height: 800 })

  const opener = `document.querySelector('.sidebar-footer [aria-label="Settings"]')`

  expect(await waitFor(page, `${opener} !== null`, 30_000)).toBe(true)

  await page.evaluate(`${opener}.click()`)

  expect(await waitFor(page, "document.querySelector('.settings-search input') !== null")).toBe(
    true,
  )

  return page
}

test('Enter opens the page of the first match and focuses the setting', async () => {
  const page = await openSettings()

  await page.evaluate("document.querySelector('.settings-search input').focus()")

  await page.type('mute')

  expect(await waitFor(page, "document.querySelector('.settings-match') !== null")).toBe(true)

  await page.press('Enter')

  expect(await waitFor(page, "document.activeElement.id === 'completion-sound-select'")).toBe(true)

  expect(
    await page.evaluate(`[
      document.querySelector('.settings-title').textContent,
      document.querySelector('.settings-search input').value,
    ]`),
  ).toEqual(['Notifications', ''])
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

    const matches = searchSettings(area, []).filter((match) => match.area === area)
    const settings = matches.filter(({ target }) => target !== null)

    const names = await page.evaluate(`${JSON.stringify(settings)}.map(({ target }) => {
      const element = document.getElementById(target)

      return (element?.labels?.[0] ?? element)?.textContent
    })`)

    expect(settings.length).toBeGreaterThan(3)

    expect(names).toEqual(settings.map(({ title }) => title))
  },
)
