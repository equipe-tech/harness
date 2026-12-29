import { expect, test } from 'bloodwright-core/runner'

import { imageBase64 } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { emulateMedia, fixturePage, until } from './bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./App.drop.fixture.ts'))

test.use({ viewport: { width: 1200, height: 600 } })

test('uploads a second heading drop while the first is pending and removes its thumbnail and chip', async ({
  page,
}) => {
  await open(page)

  await page.locator('[data-image-drop] [role=textbox]').waitFor({ state: 'attached' })

  await page.evaluate(`(() => {
    window.uploads = []
    document.addEventListener('upload', ({ detail }) => uploads.push(detail))
    window.drag = (type, name) => {
      const dataTransfer = new DataTransfer()
      const bytes = Uint8Array.from(atob('${imageBase64}'), c => c.charCodeAt(0))
      dataTransfer.items.add(new File([bytes], name, { type: 'image/png' }))
      document.querySelector('[data-image-drop] h1').dispatchEvent(
        new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })
      )
    }
    drag('dragenter', 'first.png')
  })()`)

  const overlay = page.locator('.image-drop')

  await expect(overlay).toHaveCount(1)

  await page.evaluate("drag('drop', 'first.png')")

  await until(page, "uploads.length && !document.querySelector('.image-drop')")

  await page.evaluate("drag('drop', 'second.png')")

  await until(page, 'uploads.length === 2')

  expect(await page.evaluate('uploads')).toEqual(['first.png', 'second.png'])

  const chips = page.locator('[role=textbox] [contenteditable=false]')

  const images = () =>
    page.evaluate("Array.from(document.querySelectorAll('.composer-image img'), img => img.alt)")

  await expect(page.locator('.composer-image[aria-busy=true]')).toHaveCount(2)

  expect(await chips.allTextContents()).toEqual(['first.png', 'second.png'])

  await page.evaluate("document.dispatchEvent(new Event('finish-upload'))")

  await expect(page.locator('.composer-image button')).toHaveCount(2)

  expect(await images()).toEqual(['first.png', 'second.png'])

  expect(await chips.allTextContents()).toEqual(['first.png', 'second.png'])

  await page.locator('[aria-label="Remove second.png"]').click()

  await expect(page.locator('.composer-image img')).toHaveCount(1)

  expect(await images()).toEqual(['first.png'])

  expect(await chips.allTextContents()).toEqual(['first.png'])
})

const painted = (selector: string) =>
  `document.querySelector('${selector}')?.style.getPropertyValue('--backdrop-image')`

test('a live switch to dark glass releases the hidden thread wallpaper and restores it in light mode', async ({
  page,
}) => {
  const mode = (value: string) => emulateMedia(page, { 'prefers-color-scheme': value })
  const sheet = painted('main.sheet')
  const wallpaper = painted('.window-wallpaper')
  const source = (target: string) => page.evaluate<string>(`${target}.slice(5,-2)`)

  const released = (url: string) =>
    page.evaluate(`fetch(${JSON.stringify(url)}).then(() => false, () => true)`)

  await mode('light')

  await open(page, { body: '<body data-wallpaper>' })

  await until(page, `!!${sheet}`, 30_000)

  const threadUrl = await source(sheet)

  expect(threadUrl).toMatch(/^blob:/)

  expect(await released(threadUrl)).toBe(false)

  await mode('dark')

  await until(page, `!!${wallpaper} && !${sheet}`)

  expect(await released(threadUrl)).toBe(true)

  const glassUrl = await source(wallpaper)

  await mode('light')

  await until(page, `!!${sheet} && !document.querySelector('.window-wallpaper')`)

  expect(await released(glassUrl)).toBe(true)

  expect(await source(sheet)).not.toBe(threadUrl)
})

test('New chat paints only the framed wallpaper in a glass window', async ({ page }) => {
  await open(page, { body: '<body data-home data-wallpaper>' })

  await until(page, "!!document.querySelector('main.sheet-home .backdrop')", 30_000)

  expect(await page.locator('.window-wallpaper').count()).toBe(0)
})
