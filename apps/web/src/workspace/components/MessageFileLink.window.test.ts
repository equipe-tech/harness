import { beforeAll, expect, test } from 'bun:test'

import { waitFor } from './Conversation.window.test-utils.ts'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./MessageFileLink.window.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing message file fixture bundle')
  }

  const css = await Promise.all(
    ['tokens', 'styles', 'message-file'].map((name) =>
      Bun.file(new URL(`../../${name}.css`, import.meta.url)).text(),
    ),
  )

  fixture = `(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(${JSON.stringify(css.join('\n'))})
    document.adoptedStyleSheets = [sheet];
    ${await bundle.text()}
  })()`
})

const pageUrl =
  'data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src %27none%27; frame-src blob:; img-src blob:; connect-src blob:"><body>'

const mount = async (page: Bun.WebView) => {
  await page.navigate(pageUrl)

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await page.evaluate(fixture)
}

test('isolates HTML in an opaque scriptless frame and strips navigation and network sources', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await mount(page)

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
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await mount(page)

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
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await mount(page)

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
