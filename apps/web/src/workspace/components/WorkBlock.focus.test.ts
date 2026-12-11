import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./WorkBlock.focus.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing work block fixture bundle')
  }

  fixture = await bundle.text()
})

test.each([
  { keys: ['Tab'], focused: '.work-summary' },
  { keys: ['Tab', 'Enter', 'Enter', 'Tab'], focused: '.work-steps-full' },
])(
  'moves focus from $focused to the work block when a single tool replaces its summary',
  async ({ keys, focused }) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

    await page.navigate('data:text/html,<title>Single tool focus</title><body data-single>')

    await page.evaluate(`(() => { ${fixture} })()`)

    for (const key of keys) {
      await page.press(key)
    }

    expect(await page.evaluate(`document.activeElement.matches('${focused}')`)).toBe(true)

    await page.evaluate("document.querySelector('#close-work').click()")

    expect(await page.evaluate("document.activeElement.matches('.work:has(.work-single)')")).toBe(
      true,
    )
  },
)

test.each([
  { keys: ['Enter'], focused: '.work-range', expected: '.work-summary', expanded: 'true' },
  { keys: [], focused: '.work-range', expected: '.work-summary', expanded: 'false' },
  { keys: ['Tab'], focused: '#close-work', expected: '#close-work', expanded: 'false' },
])(
  'preserves focus on live close ($focused, expanded: $expanded)',
  async ({ keys, focused, expected, expanded }) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

    await page.navigate('data:text/html,<title>Work range focus</title>')

    await page.evaluate(`(() => { ${fixture} })()`)

    for (const key of ['Tab', 'Tab', ...keys]) {
      await page.press(key)
    }

    expect(await page.evaluate(`document.activeElement.matches('${focused}')`)).toBe(true)

    await page.evaluate("document.querySelector('#close-work').click()")

    expect(await page.evaluate("document.querySelector('.work-range')")).toBeNull()

    expect(
      await page.evaluate("document.querySelector('.work-summary').getAttribute('aria-expanded')"),
    ).toBe(expanded)

    expect(await page.evaluate(`document.activeElement.matches('${expected}')`)).toBe(true)
  },
)
