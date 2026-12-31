import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'
import { pinch } from '../../pinch.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./MermaidBlock.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'mermaid', 'zoom-viewer'],
})

const policy =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src blob:; connect-src blob:"

const mount = async (code: string, draft?: string) => {
  const saved = draft === undefined ? '' : ` data-draft="${Bun.escapeHTML(draft)}"`

  const page = await openPage({
    head: `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
    body: `<body class="markdown"${saved}>${Bun.escapeHTML(code)}`,
  })

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  })

  expect(
    await waitFor(
      page,
      "document.querySelector('img')?.naturalWidth || document.querySelector('pre')",
    ),
  ).toBe(true)

  return page
}

test('renders a chart as a themed blob and keeps its exact source available', async () => {
  const code = 'xychart-beta\n x-axis [Jan, Feb]\n bar [10, 20]\n'

  const page = await mount(code)

  const readChart = () =>
    page.evaluate<{ background: string; isolated: boolean; month: boolean }>(`(async () => {
    const image = document.querySelector('img')
    const svg = await (await fetch(image.src)).text()
    const chart = new DOMParser().parseFromString(svg, 'image/svg+xml')
    return {
      isolated: image.src.startsWith('blob:') && !document.querySelector('svg text'),
      month: chart.documentElement.textContent.includes('Feb'),
      background: chart.querySelector('rect').getAttribute('fill'),
    }
  })()`)

  const dark = await readChart()

  expect(dark).toMatchObject({ isolated: true, month: true })

  const url = await page.evaluate("document.querySelector('img').src")

  await page.evaluate("document.documentElement.dataset.theme = 'light'")

  expect(
    await waitFor(
      page,
      `document.querySelector('img')?.naturalWidth && document.querySelector('img').src !== ${JSON.stringify(url)}`,
    ),
  ).toBe(true)

  const light = await readChart()

  expect(light).toMatchObject({ isolated: true, month: true })

  expect(light.background).not.toBe(dark.background)

  await page.click('[aria-label="Show source"]')

  expect(await page.evaluate("document.querySelector('code').textContent")).toBe(code)

  await page.click('[aria-label="Show diagram"]')

  expect(await waitFor(page, "document.querySelector('img')?.naturalWidth")).toBe(true)
})

const wrap = '[aria-label="Wrap lines"]'

test('carries a streamed wrap choice into saved Mermaid source and lets the user reverse it', async () => {
  const page = await mount('flowchart LR\n A --> B', 'flowchart LR\n A\n')

  await page.click(wrap)

  await page.click('#save')

  expect(await waitFor(page, "document.querySelector('img')?.naturalWidth")).toBe(true)

  await page.click('[aria-label="Show source"]')

  expect(await page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")).toBe(true)

  await page.click(wrap)

  expect(await page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")).toBe(false)
})

test('keeps the original code instead of a broken image on invalid syntax', async () => {
  const page = await mount('not-a-diagram <img src=x>')

  expect(await page.evaluate("document.querySelector('code')?.textContent")).toBe(
    'not-a-diagram <img src=x>',
  )

  expect(await page.evaluate("document.querySelector('img')")).toBeNull()

  await page.click(wrap)

  expect(await page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")).toBe(true)
})

test('expands an inert flowchart, fits it after zoom and returns focus on Escape', async () => {
  const page = await mount('flowchart LR\n A --> B\n click B "https://example.org"')

  const svg = await page.evaluate("fetch(document.querySelector('img').src).then(r => r.text())")

  expect(svg).not.toContain('example.org')

  expect(
    await page.evaluate(`(() => {
    const image = document.querySelector('img')
    const context = document.createElement('canvas').getContext('2d')
    context.drawImage(image, 0, 0)
    const pixels = context.getImageData(0, 0, image.naturalWidth, image.naturalHeight).data
    return pixels.some((channel, offset) => offset % 4 === 0 && channel > 150)
  })()`),
  ).toBe(true)

  expect(await page.evaluate("document.body.getAttribute('data-violation')")).toBeNull()

  const inlineWidth = () =>
    page.evaluate<number>("document.querySelector('.inline-stage img').offsetWidth")

  const fitted = await inlineWidth()

  await pinch(page, 180, 100, -40)

  expect(
    await waitFor(
      page,
      `Math.abs(document.querySelector('.inline-stage img').offsetWidth - ${fitted * 1.49}) < 2`,
    ),
  ).toBe(true)

  await page.click('.zoom-pad [aria-label="Reset zoom"]')

  expect(await inlineWidth()).toBe(fitted)

  await page.click('[aria-label="Expand diagram"]')

  const viewer = `document.querySelector('[role=dialog] img')`

  expect(await waitFor(page, `${viewer}?.naturalWidth`)).toBe(true)

  expect(await waitFor(page, "document.activeElement.closest('[role=dialog]') !== null")).toBe(true)

  const width = () => page.evaluate<number>(`${viewer}.width`)

  const fit = await width()

  await page.click('[role=dialog] [aria-label="Zoom in"]')

  expect(await width()).toBeGreaterThan(fit)

  await page.click('[role=dialog] [aria-label="Reset zoom"]')

  expect(await width()).toBe(fit)

  await pinch(page, 180, 320, -40)

  expect(
    await waitFor(page, "document.querySelector('.zoom-controls').textContent.includes('149%')"),
  ).toBe(true)

  await page.click('[role=dialog] [aria-label="Zoom in"]')

  expect(await waitFor(page, `Math.abs(${viewer}.width - ${fit * 1.5}) <= 1`)).toBe(true)

  await page.click('[role=dialog] [aria-label="Reset zoom"]')

  await page.click('[aria-label="Full screen"]')

  expect(await page.evaluate("document.querySelector('[role=dialog]').offsetWidth")).toBe(360)

  await page.press('Escape')

  expect(
    await waitFor(page, `document.activeElement.matches('[aria-label="Expand diagram"]')`),
  ).toBe(true)
})
