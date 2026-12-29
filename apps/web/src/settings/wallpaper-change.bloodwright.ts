import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./wallpaper-change.fixture.ts'))

const pick = async (page: Page, name: string, fill: string) => {
  await page.locator('input[type=file]').waitFor({ state: 'attached' })

  await page.evaluate(`(async () => {
    const canvas = new OffscreenCanvas(2, 2)
    const context = canvas.getContext('2d')
    context.fillStyle = '${fill}'
    context.fillRect(0, 0, 2, 2)
    const transfer = new DataTransfer()
    transfer.items.add(new File([await canvas.convertToBlob()], '${name}', { type: 'image/png' }))
    const input = document.querySelector('input[type=file]')
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

const release = async (page: Page) => {
  await page.evaluate("document.dispatchEvent(new Event('release'))")

  await until(page, '!!document.body.dataset.readback')

  return await page.evaluate('JSON.parse(document.body.dataset.readback)')
}

test.use({ viewport: { width: 800, height: 600 } })

test('the last picked wallpaper replaces an in-flight save on screen and after reload', async ({
  page,
}) => {
  await open(page)

  await pick(page, 'first.png', '#ff0000')

  await until(page, "document.body.dataset.paused === 'true'")

  await pick(page, 'second.png', '#00ff00')

  const filename = page.locator('.background-actions label').first()

  await expect(filename).toHaveText(/^second\.png$/)

  expect(await release(page)).toEqual({ restored: 'second.png', matches: true })

  expect(await filename.textContent()).toBe('second.png')

  expect(
    await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="Change background"]')
    return document.getElementById(input.getAttribute('aria-describedby'))?.textContent
  })()`),
  ).toBe('second.png')
})

test('a refused wallpaper write reports failure and leaves the wallpaper unchanged', async ({
  page,
}) => {
  await open(page, { body: '<body data-full>' })

  await pick(page, 'failed.png', '#ffffff')

  await until(page, "!!document.querySelector('.theme-settings [role=alert]')")

  expect(await release(page)).toEqual({ restored: null, matches: null })
})
