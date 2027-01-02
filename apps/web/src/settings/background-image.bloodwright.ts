import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../bloodwright.test-utils.ts'

const openFixture = fixturePage(import.meta.resolve('./background-image.fixture.ts'))

type Wallpaper = {
  readonly name: string
  readonly type: string
  readonly legacy: boolean
  readonly decoded: ReadonlyArray<number>
  readonly saved: string
  readonly restored: string
  readonly failure: string
  readonly kept: string
  readonly sameBytes: boolean
  readonly legacyName: string
}

const open = async (page: Page) => {
  await openFixture(page)

  await until(page, '!!document.body.dataset.wallpaper', 30_000)

  return await page.evaluate<Wallpaper>('JSON.parse(document.body.dataset.wallpaper)')
}

test.use({ viewport: { width: 800, height: 600 } })

test('saving a wallpaper preserves its name and the legacy JPEG through reload', async ({
  page,
}) => {
  const { name, type, legacy, decoded, saved, restored } = await open(page)

  expect({ name, type, legacy, decoded }).toEqual({
    name: 'céu; mar, 1.png',
    type: 'image/jpeg',
    legacy: true,
    decoded: [3, 3],
  })

  expect(saved).toMatch(/^ffd8ff/)
  expect(restored).toEqual(saved)
})

test('a failed same-image replacement keeps the original filename but a legacy re-save does not', async ({
  page,
}) => {
  const { failure, kept, sameBytes, legacyName } = await open(page)

  expect({ failure, kept, sameBytes, legacyName }).toEqual({
    failure: 'Unstorable',
    kept: 'old.png',
    sameBytes: true,
    legacyName: '',
  })
})
