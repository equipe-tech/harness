import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'
import { pinch } from '../../pinch.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./MessageFileLink.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'message-file', 'zoom-viewer'],
})

const policy =
  "default-src 'none'; script-src 'self'; style-src 'self'; frame-src blob:; img-src blob:; media-src blob:; connect-src blob:"

const mount = async () => {
  const page = await openPage({
    head: `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
  })

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  })

  return page
}

test('isolates HTML in an opaque scriptless frame and strips navigation and network sources', async () => {
  const page = await mount()

  await page.click('[title="report.html"]')

  expect(await waitFor(page, "document.querySelector('iframe')?.srcdoc")).toBe(true)

  const html = await page.evaluate("document.querySelector('iframe').srcdoc")

  expect(await page.evaluate("document.querySelector('iframe').getAttribute('sandbox')")).toBe('')

  expect(html).toContain("default-src 'none'")
  expect(html).toContain('<h1>Weekly report</h1>')
  expect(html).not.toContain('example.invalid')
  expect(html).not.toContain('<script')
})

test('brings a distant line into view and returns keyboard focus on Escape', async () => {
  const page = await mount()

  await page.evaluate(`document.querySelector('[title$=":101:3"]').focus()`)

  await page.press('Enter')

  expect(await waitFor(page, `document.querySelector('pre')?.scrollTop > 0`)).toBe(true)

  expect(
    await page.evaluate(`(() => {
    const bounds = document.querySelector('pre').getBoundingClientRect()
    const target = document.querySelector('mark').getBoundingClientRect()
    return target.top >= bounds.top && target.bottom <= bounds.bottom
  })()`),
  ).toBe(true)

  expect(await page.evaluate("document.querySelector('[data-column]').textContent")).toBe('r')

  await page.press('Escape')

  expect(await waitFor(page, `document.activeElement.matches('[title$=":101:3"]')`)).toBe(true)
})

test('loads raster images inline and in the dialog and releases the PDF URL on close', async () => {
  const page = await mount()

  expect(
    await waitFor(page, `document.querySelector('button img[alt="Plot"]')?.naturalWidth > 0`),
  ).toBe(true)

  await page.click('button[title="chart.png"]')

  expect(
    await waitFor(
      page,
      `document.querySelector('[role=dialog] img[alt="Plot"]')?.naturalWidth > 0`,
    ),
  ).toBe(true)

  await page.click('[aria-label="Close preview"]')

  expect(await waitFor(page, "!document.querySelector('[role=dialog]')")).toBe(true)

  await page.click('button[title="report.pdf"]')

  expect(await waitFor(page, "document.querySelector('iframe')?.src.startsWith('blob:')")).toBe(
    true,
  )

  expect(
    await page.evaluate(
      `fetch(window.previewUrl = document.querySelector('iframe').src).then(r => r.headers.get('content-type'))`,
    ),
  ).toBe('application/pdf')

  await page.click('[aria-label="Close preview"]')

  expect(await waitFor(page, "!document.querySelector('iframe')")).toBe(true)

  expect(await page.evaluate('fetch(window.previewUrl).then(() => true, () => false)')).toBe(false)
})

test('plays a video inline and in the dialog and plays audio in the dialog', async () => {
  const page = await mount()

  const loaded = (selector: string) =>
    waitFor(page, `document.querySelector('${selector}')?.readyState > 0`)

  expect(await loaded('button video[aria-label="Recording"]')).toBe(true)

  expect(await page.evaluate("document.querySelector('button video').controls")).toBe(false)

  await page.click('button[title="clip.webm"]')

  expect(await loaded('[role=dialog] video[controls]')).toBe(true)

  await page.click('[aria-label="Close preview"]')

  expect(await waitFor(page, "!document.querySelector('[role=dialog]')")).toBe(true)

  await page.click('button[title="tone.wav"]')

  expect(await loaded('[role=dialog] audio[controls]')).toBe(true)
})

test('opens an inline video with a pinch and enlarges it with another', async () => {
  const page = await mount()

  const video = "document.querySelector('[role=dialog] video')"

  expect(await waitFor(page, "document.querySelector('button video')?.readyState > 0")).toBe(true)

  const { x, y } = await page.evaluate<{ x: number; y: number }>(`(() => {
    const { left, top, width, height } = document.querySelector('button video').getBoundingClientRect()
    return { x: left + width / 2, y: top + height / 2 }
  })()`)

  await pinch(page, x, y, -10)

  expect(await waitFor(page, `${video}?.offsetWidth === 64`)).toBe(true)

  expect(await waitFor(page, 'document.getAnimations().length === 0')).toBe(true)

  await pinch(page, 180, 320, -50)

  expect(await waitFor(page, `${video}.offsetWidth === 106`)).toBe(true)
})
