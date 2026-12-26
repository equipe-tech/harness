import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./background-image.fixture.ts'))

test('saving a wallpaper preserves its name and the legacy JPEG through reload', async () => {
  const page = await openPage()

  expect(await waitFor(page, '!!document.body.dataset.wallpaper')).toBe(true)

  const result = await page.evaluate<{ saved: string; restored: string }>(
    'JSON.parse(document.body.dataset.wallpaper)',
  )

  expect(result).toMatchObject({
    name: 'céu; mar, 1.png',
    type: 'image/jpeg',
    legacy: true,
    decoded: [3, 3],
  })

  expect(result.saved).toStartWith('ffd8ff')
  expect(result.restored).toEqual(result.saved)
})

test('a failed same-image replacement keeps the original filename but a legacy re-save does not', async () => {
  const page = await openPage()

  expect(await waitFor(page, '!!document.body.dataset.wallpaper')).toBe(true)

  expect(await page.evaluate('JSON.parse(document.body.dataset.wallpaper)')).toMatchObject({
    failure: 'Unstorable',
    kept: 'old.png',
    sameBytes: true,
    legacyName: '',
  })
})
