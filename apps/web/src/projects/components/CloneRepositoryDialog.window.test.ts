import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [
      Bun.fileURLToPath(import.meta.resolve('./CloneRepositoryDialog.window.fixture.ts')),
    ],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing clone dialog fixture bundle')
  }

  const tokens = await Bun.file(new URL('../../tokens.css', import.meta.url)).text()

  const styles = await Bun.file(new URL('../../styles.css', import.meta.url)).text()

  fixture = `(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(${JSON.stringify(tokens + styles)})
    document.adoptedStyleSheets = [sheet];
    ${await bundle.text()}
  })()`
})

const search = 'document.querySelector(\'input[aria-controls="clone-repository-list"]\')'

const visibleSelection = (page: Bun.WebView, position: number) =>
  page.evaluate(`new Promise(resolve => {
    const deadline = performance.now() + 3000
    const check = () => {
      const list = document.getElementById('clone-repository-list')
      const row = document.getElementById(${search}?.getAttribute('aria-activedescendant'))
      if (list && list.contains(row) && row.ariaPosInSet === '${position}' && row.ariaSelected === 'true') {
        const top = list.getBoundingClientRect().top + list.clientTop
        const rect = row.getBoundingClientRect()
        if (rect.height > 0 && rect.top >= top && rect.bottom <= top + list.clientHeight) {
          return resolve(true)
        }
      }
      if (performance.now() >= deadline) resolve(false)
      else requestAnimationFrame(check)
    }
    check()
  })`)

test('scrolls the keyboard-selected repository fully into view beyond the first screen', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate(
    'data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src %27none%27"><body>',
  )

  await page.evaluate(fixture)

  expect(await visibleSelection(page, 1)).toBe(true)

  await page.evaluate(`${search}.focus()`)

  for (let step = 0; step < 20; step++) {
    await page.press('ArrowDown')
  }

  expect(await visibleSelection(page, 21)).toBe(true)

  await page.evaluate("document.getElementById('clone-repository-list').scrollTop = 1200")

  expect(
    await page.evaluate(`new Promise(resolve => {
      const deadline = performance.now() + 3000
      const check = () => {
        if (document.querySelector('#clone-repository-list [aria-posinset="32"]')) return resolve(true)
        if (performance.now() >= deadline) resolve(false)
        else requestAnimationFrame(check)
      }
      check()
    })`),
  ).toBe(true)

  expect(
    await page.evaluate("document.getElementById('clone-repository-list').scrollTop"),
  ).toBeGreaterThan(0)
})
