import { expect, test } from 'bun:test'

import { attachmentSizeLimit } from '@harness/contracts/input-attachment'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./markup-export.fixture.ts'))

type Exported = {
  readonly name: string
  readonly type: string
  readonly bytes: number
  readonly shown: { readonly width: number; readonly height: number }
  readonly size: { readonly width: number; readonly height: number }
  readonly marked: readonly [number, number, number, number]
  readonly untouched: readonly [number, number, number, number]
}

const exported = async (source: string) => {
  const page = await openPage()

  await waitFor(page, "'exported' in window")

  const result = await page.evaluate<Exported | null>(`exported('${source}')`)

  if (result === null) {
    throw new Error(`Could not export ${source}`)
  }

  return result
}

const isRed = ([red, green, blue]: Exported['marked']) => red > 180 && green < 120 && blue < 120

test('a rotated photo keeps the orientation that the user drew on', async () => {
  const photo = await exported('rotated')

  expect(photo).toMatchObject({
    name: 'photo.jpg',
    type: 'image/jpeg',
    shown: { width: 200, height: 300 },
    size: { width: 200, height: 300 },
  })

  expect(isRed(photo.marked)).toBe(true)
})

test('a transparent image stays transparent under its marks', async () => {
  const image = await exported('transparent')

  expect(image.type).toBe('image/png')

  expect(isRed(image.marked)).toBe(true)

  expect(image.untouched[3]).toBe(0)
})

test('an export over the attachment limit is compressed below it and keeps its marks', async () => {
  const image = await exported('oversized')

  expect(image.bytes).toBeLessThanOrEqual(attachmentSizeLimit)

  expect(image).toMatchObject({ name: 'noise.png', size: { width: 1800, height: 1200 } })

  expect(isRed(image.marked)).toBe(true)
})

test('an image that cannot be decoded exports nothing', async () => {
  const page = await openPage()

  await waitFor(page, "'exported' in window")

  expect(await page.evaluate<unknown>("exported('broken')")).toBeNull()
})
