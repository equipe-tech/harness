import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { bundleUrl, fetchText, serverUrl, until } from '../../bloodwright.test-utils.ts'

test.use({ viewport: { width: 360, height: 640 } })

const pageUrl = (css: string) =>
  `data:text/html,${encodeURIComponent(`<!doctype html><style>${css}</style>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src blob:; connect-src blob:"><body class="markdown">`)}`

const mount = async (page: Page, code: string, draft?: string) => {
  const [fixture, css] = await Promise.all([
    fetchText(bundleUrl(import.meta.resolve('./MermaidBlock.browser.fixture.ts'))),
    fetchText(serverUrl('/styles?names=tokens,styles,mermaid')),
  ])

  await page.goto(pageUrl(css))

  if (draft !== undefined) {
    await page.evaluate(`document.body.dataset.draft = ${JSON.stringify(draft)}`)
  }

  await page.evaluate(
    `(() => { document.body.textContent = ${JSON.stringify(code)}; ${fixture} })()`,
  )

  await until(page, "document.querySelector('img')?.naturalWidth || document.querySelector('pre')")
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

const wraps = (page: Page) =>
  page.evaluate("document.querySelector('pre').hasAttribute('data-wrap')")

test('renders a chart as a themed blob and keeps its exact source available', async ({ page }) => {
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

  const { background: dark, ...darkChart } = await readChart()

  expect(darkChart).toEqual({ isolated: true, month: true })

  const url = await page.evaluate("document.querySelector('img').src")

  await page.evaluate("document.documentElement.dataset.theme = 'light'")

  await until(
    page,
    `document.querySelector('img')?.naturalWidth && document.querySelector('img').src !== ${JSON.stringify(url)}`,
  )

  const { background: light, ...lightChart } = await readChart()

  expect(lightChart).toEqual({ isolated: true, month: true })

  expect(light).not.toBe(dark)

  await button(page, 'Show source').click()

  expect(await page.locator('code').textContent()).toBe(code)

  await button(page, 'Show diagram').click()

  await until(page, "document.querySelector('img')?.naturalWidth")
})

test('carries a streamed wrap choice into saved Mermaid source and lets the user reverse it', async ({
  page,
}) => {
  await mount(page, 'flowchart LR\n A --> B', 'flowchart LR\n A\n')

  await button(page, 'Wrap lines').click()

  await button(page, 'Save').click()

  await until(page, "document.querySelector('img')?.naturalWidth")

  await button(page, 'Show source').click()

  expect(await wraps(page)).toBe(true)

  await button(page, 'Wrap lines').click()

  expect(await wraps(page)).toBe(false)
})

test('keeps the original code instead of a broken image on invalid syntax', async ({ page }) => {
  await mount(page, 'not-a-diagram <img src=x>')

  expect(await page.locator('code').textContent()).toBe('not-a-diagram <img src=x>')

  expect(await page.locator('img').count()).toBe(0)

  await button(page, 'Wrap lines').click()

  expect(await wraps(page)).toBe(true)
})

test('expands an inert flowchart, fits it after zoom and returns focus on Escape', async ({
  page,
}) => {
  await mount(page, 'flowchart LR\n A --> B\n click B "https://example.org"')

  const svg = await page.evaluate<string>(
    "fetch(document.querySelector('img').src).then(r => r.text())",
  )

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

  expect(await page.evaluate("document.body.getAttribute('data-violation')")).toBe(null)

  await button(page, 'Expand diagram').click()

  const viewer = "document.querySelector('[role=dialog] img')"

  await until(page, `${viewer}?.naturalWidth`)

  await until(page, "document.activeElement.closest('[role=dialog]') !== null")

  const width = () => page.evaluate<number>(`${viewer}.width`)

  const fit = await width()

  await button(page, 'Zoom in').click()

  expect((await width()) > fit).toBe(true)

  await button(page, 'Reset zoom').click()

  expect(await width()).toBe(fit)

  await button(page, 'Full screen').click()

  expect(await page.evaluate("document.querySelector('[role=dialog]').offsetWidth")).toBe(360)

  await page.keyboard.press('Escape')

  await until(page, `document.activeElement.matches('[aria-label="Expand diagram"]')`)
})
