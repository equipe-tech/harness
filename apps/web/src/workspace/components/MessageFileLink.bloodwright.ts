import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { bundleUrl, fetchText, serverUrl, until } from '../../bloodwright.test-utils.ts'

test.use({ viewport: { width: 360, height: 640 } })

const pageUrl =
  'data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src %27none%27; frame-src blob:; img-src blob:; connect-src blob:"><body>'

const mount = async (page: Page) => {
  const [fixture, css] = await Promise.all([
    fetchText(bundleUrl(import.meta.resolve('./MessageFileLink.window.fixture.ts'))),
    fetchText(serverUrl('/styles?names=tokens,styles,message-file')),
  ])

  await page.goto(pageUrl)

  await page.evaluate(`(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(${JSON.stringify(css)})
    document.adoptedStyleSheets = [sheet];
    ${fixture}
  })()`)
}

test('isolates HTML in an opaque scriptless frame and strips navigation and network sources', async ({
  page,
}) => {
  await mount(page)

  await page.locator('[title="report.html"]').click()

  await until(page, "document.querySelector('iframe')?.srcdoc")

  const frame = page.locator('iframe')

  await expect(frame).toHaveAttribute('sandbox', '')

  const html = await page.evaluate<string>("document.querySelector('iframe').srcdoc")

  expect(html).toContain("default-src 'none'")
  expect(html).toContain('<h1>Weekly report</h1>')
  expect(html).not.toContain('example.invalid')
  expect(html).not.toContain('<script')
})

test('brings a distant line into view and returns keyboard focus on Escape', async ({ page }) => {
  await mount(page)

  await page.locator('[title$=":101:3"]').press('Enter')

  await until(page, "document.querySelector('pre')?.scrollTop > 0")

  expect(
    await page.evaluate(`(() => {
      const bounds = document.querySelector('pre').getBoundingClientRect()
      const target = document.querySelector('mark').getBoundingClientRect()
      return target.top >= bounds.top && target.bottom <= bounds.bottom
    })()`),
  ).toBe(true)

  expect(await page.locator('[data-column]').textContent()).toBe('r')

  await page.keyboard.press('Escape')

  await until(page, `document.activeElement.matches('[title$=":101:3"]')`)
})

test('loads raster images inline and in the dialog and releases the PDF URL on close', async ({
  page,
}) => {
  await mount(page)

  await until(page, `document.querySelector('button img[alt="Plot"]')?.naturalWidth > 0`)

  await page.locator('button[title="chart.png"]').click()

  await until(page, `document.querySelector('[role=dialog] img[alt="Plot"]')?.naturalWidth > 0`)

  const close = page.getByRole('button', { name: 'Close preview', exact: true })

  await close.click()

  await expect(page.locator('[role=dialog]')).toHaveCount(0)

  await page.locator('button[title="report.pdf"]').click()

  await until(page, "document.querySelector('iframe')?.src.startsWith('blob:')")

  expect(
    await page.evaluate(
      "fetch(window.previewUrl = document.querySelector('iframe').src).then(r => r.headers.get('content-type'))",
    ),
  ).toBe('application/pdf')

  await close.click()

  await expect(page.locator('iframe')).toHaveCount(0)

  expect(await page.evaluate('fetch(window.previewUrl).then(() => true, () => false)')).toBe(false)
})
