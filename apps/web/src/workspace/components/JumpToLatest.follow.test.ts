import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./JumpToLatest.follow.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing jump to latest fixture bundle')
  }

  fixture = await bundle.text()
})

const settled = (page: Bun.WebView, condition: string) =>
  page.evaluate(`new Promise((resolve) => {
    const deadline = performance.now() + 2000
    const check = () => (${condition}) || performance.now() > deadline ? resolve(${condition}) : requestAnimationFrame(check)
    check()
  })`)

test('follows the sheet timeline from inside the composer and resumes after a jump', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360 })

  await page.navigate('data:text/html,<title>Jump to latest</title>')

  await page.evaluate(`(() => { ${fixture} })()`)

  const control = "document.querySelector('.jump-latest')"
  const timeline = "document.querySelector('.timeline')"

  await page.evaluate(`${timeline}.scrollTop = 1800`)

  expect(await settled(page, `${control}.inert`)).toBe(true)

  await page.evaluate(`${timeline}.scrollTop = 0`)

  expect(await settled(page, `!${control}.inert`)).toBe(true)

  await page.evaluate("document.querySelector('.jump-latest-button').click()")

  expect(await settled(page, `${control}.inert`)).toBe(true)

  expect(await settled(page, `${timeline}.scrollTop === 1800`)).toBe(true)
})
