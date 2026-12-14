import { beforeAll, expect, test } from 'bun:test'

import { waitFor } from './Conversation.window.test-utils.ts'

let fixture: string
let html: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./MermaidBlock.browser.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing diagram fixture bundle')
  }

  const css = await Promise.all(
    ['tokens', 'styles', 'mermaid'].map((name) =>
      Bun.file(new URL(`../../${name}.css`, import.meta.url)).text(),
    ),
  )

  const policy = "default-src 'none'; style-src 'self'; img-src blob:; connect-src blob:"

  html = encodeURIComponent(`<!doctype html><style>${css.join('\n')}</style>
    <meta http-equiv="Content-Security-Policy" content="${policy}"><body class="markdown">`)

  fixture = await bundle.text()
})

const mount = async (page: Bun.WebView, code: string, draft?: string) => {
  await page.navigate(`data:text/html,${html}`)

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  })

  if (draft !== undefined) {
    await page.evaluate(`document.body.dataset.draft = ${JSON.stringify(draft)}`)
  }

  await page.evaluate(
    `(() => { document.body.textContent = ${JSON.stringify(code)}; ${fixture} })()`,
  )

  expect(
    await waitFor(
      page,
      "document.querySelector('img')?.naturalWidth || document.querySelector('pre')",
    ),
  ).toBe(true)
}

test('renders a chart as a themed blob and keeps its exact source available', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

  const code = 'xychart-beta\n x-axis [Jan, Feb]\n bar [10, 20]\n'

  await mount(page, code)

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
  await using page = new Bun.WebView({ backend: 'chrome' })

  await mount(page, 'flowchart LR\n A --> B', 'flowchart LR\n A\n')

  await page.click(wrap)

  await page.click('#save')

  expect(await waitFor(page, "document.querySelector('img')?.naturalWidth")).toBe(true)

  await page.click('[aria-label="Show source"]')

  expect(await page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")).toBe(true)

  await page.click(wrap)

  expect(await page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")).toBe(false)
})

test('keeps the original code instead of a broken image on invalid syntax', async () => {
  await using page = new Bun.WebView({ backend: 'chrome' })

  await mount(page, 'not-a-diagram <img src=x>')

  expect(await page.evaluate("document.querySelector('code')?.textContent")).toBe(
    'not-a-diagram <img src=x>',
  )

  expect(await page.evaluate("document.querySelector('img')")).toBeNull()

  await page.click(wrap)

  expect(await page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")).toBe(true)
})

test('expands an inert flowchart, fits it after zoom and returns focus on Escape', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await mount(page, 'flowchart LR\n A --> B\n click B "https://example.org"')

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

  await page.click('[aria-label="Expand diagram"]')

  const viewer = `document.querySelector('[role=dialog] img')`

  expect(await waitFor(page, `${viewer}?.naturalWidth`)).toBe(true)

  expect(await waitFor(page, "document.activeElement.closest('[role=dialog]') !== null")).toBe(true)

  const width = () => page.evaluate<number>(`${viewer}.width`)

  const fit = await width()

  await page.click('[aria-label="Zoom in"]')

  expect(await width()).toBeGreaterThan(fit)

  await page.click('[aria-label="Reset zoom"]')

  expect(await width()).toBe(fit)

  await page.click('[aria-label="Full screen"]')

  expect(await page.evaluate("document.querySelector('[role=dialog]').offsetWidth")).toBe(360)

  await page.press('Escape')

  expect(
    await waitFor(page, `document.activeElement.matches('[aria-label="Expand diagram"]')`),
  ).toBe(true)
})
