import { expect, test } from 'bun:test'

import { imageBase64 } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.drop.fixture.ts'))
const composer = "document.querySelector('[data-image-drop] message-field')"

test('uploads a second heading drop while the first is pending and removes its thumbnail and chip', async () => {
  const page = await openPage({ width: 1200 })

  expect(await waitFor(page, composer, 30_000)).toBe(true)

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

  expect(await waitFor(page, "document.querySelector('.image-drop')")).toBe(true)

  await page.evaluate("drag('drop', 'first.png')")

  expect(await waitFor(page, "uploads.length && !document.querySelector('.image-drop')")).toBe(true)

  await page.evaluate("drag('drop', 'second.png')")

  expect(await waitFor(page, 'uploads.length === 2')).toBe(true)

  expect(await page.evaluate('uploads')).toEqual(['first.png', 'second.png'])

  const images = `Array.from(document.querySelectorAll('.composer-image img'), img => img.alt)`
  const chips = `Array.from(document.querySelectorAll('[role=textbox] [contenteditable=false]'), chip => chip.textContent)`

  expect(
    await waitFor(
      page,
      "document.querySelectorAll('.composer-image[aria-busy=true]').length === 2",
    ),
  ).toBe(true)

  expect(await page.evaluate(chips)).toEqual(['first.png', 'second.png'])

  await page.evaluate("document.dispatchEvent(new Event('finish-upload'))")

  expect(
    await waitFor(
      page,
      `document.querySelectorAll('.composer-image [aria-label^="Remove"]').length === 2`,
    ),
  ).toBe(true)

  expect(await page.evaluate(images)).toEqual(['first.png', 'second.png'])

  expect(await page.evaluate(chips)).toEqual(['first.png', 'second.png'])

  await page.evaluate(`document.querySelector('[aria-label="Remove second.png"]').click()`)

  expect(await waitFor(page, `${images}.length === 1`)).toBe(true)

  expect(await page.evaluate(images)).toEqual(['first.png'])

  expect(await page.evaluate(chips)).toEqual(['first.png'])
})

const painted = (selector: string) =>
  `document.querySelector('${selector}')?.style.getPropertyValue('--backdrop-image')`

test('a live switch to dark glass releases the hidden thread wallpaper and restores it in light mode', async () => {
  const glass = await openPage({ width: 1200, body: '<body data-wallpaper>' })

  const mode = (value: string) =>
    glass.cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    })

  const sheet = painted('main.sheet')
  const wallpaper = painted('.window-wallpaper')
  const source = (target: string) => glass.evaluate<string>(`${target}.slice(5,-2)`)

  const released = (url: string) =>
    glass.evaluate(`fetch(${JSON.stringify(url)}).then(() => false, () => true)`)

  await mode('light')

  expect(await waitFor(glass, `!!${sheet}`)).toBe(true)

  const threadUrl = await source(sheet)

  expect(threadUrl).toStartWith('blob:')

  expect(await released(threadUrl)).toBe(false)

  await mode('dark')

  expect(await waitFor(glass, `!!${wallpaper} && !${sheet}`)).toBe(true)

  expect(await released(threadUrl)).toBe(true)

  const glassUrl = await source(wallpaper)

  await mode('light')

  expect(await waitFor(glass, `!!${sheet} && !document.querySelector('.window-wallpaper')`)).toBe(
    true,
  )

  expect(await released(glassUrl)).toBe(true)

  expect(await source(sheet)).not.toBe(threadUrl)
})

test('New chat paints only the framed wallpaper in a glass window', async () => {
  const home = await openPage({ width: 1200, body: '<body data-home data-wallpaper>' })

  expect(await waitFor(home, "!!document.querySelector('main.sheet-home .backdrop')")).toBe(true)

  expect(await home.evaluate("document.querySelectorAll('.window-wallpaper').length")).toBe(0)
})
