import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ComposerDrawer.fit.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const rows = `[...document.querySelectorAll('[role=option]')].map((row) => {
  const name = row.querySelector('.composer-drawer-name')

  return {
    nameClipped: name.scrollWidth > name.clientWidth,
    descriptionReadable: name.nextElementSibling.clientWidth >= 80,
    overflows: row.scrollWidth > row.clientWidth,
  }
})`

test('clips a name only when the row is full and keeps room for its description', async () => {
  const page = await openPage({ width: 500, height: 600 })

  expect(await waitFor(page, "document.querySelector('[role=option]') !== null")).toBe(true)

  expect(await page.evaluate(rows)).toEqual([
    { nameClipped: false, descriptionReadable: true, overflows: false },
    { nameClipped: true, descriptionReadable: true, overflows: false },
    { nameClipped: false, descriptionReadable: true, overflows: false },
  ])
})
