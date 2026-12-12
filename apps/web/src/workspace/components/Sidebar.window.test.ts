import { beforeAll, expect, test } from 'bun:test'

let fixture: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./Sidebar.window.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing sidebar fixture bundle')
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

const mount = async (page: Bun.WebView, projects = false) => {
  await page.navigate(
    `data:text/html,<meta http-equiv="Content-Security-Policy" content="style-src %27self%27"><body ${projects ? 'data-projects' : ''}>`,
  )

  await page.evaluate(fixture)
}

const settled = (page: Bun.WebView, condition: string) =>
  page.evaluate(`new Promise(resolve => {
    const deadline = performance.now() + 2000
    const check = () => (${condition}) || performance.now() > deadline ? resolve(Boolean(${condition})) : requestAnimationFrame(check)
    check()
  })`)

const sidebar = "document.getElementById('workspace-sidebar')"
const row = (index: number) => `document.querySelector('button[title^="Task ${index} ("]')`
const rows = "document.querySelectorAll('button[data-status]').length"
const search = "document.querySelector('input[type=search]')"

test('bounds the narrow sidebar and keeps the focused thread, its neighbors and menu reachable on a deep scroll', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await mount(page)

  expect(await settled(page, `${row(120)}?.ariaCurrent === 'true'`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  expect(
    await page.evaluate(
      `[${row(120)}.closest('li').ariaPosInSet, ${row(120)}.closest('li').ariaSetSize]`,
    ),
  ).toEqual(['121', '240'])

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight / 2`)

  expect(await settled(page, `${row(124)}`)).toBe(true)

  await page.evaluate(`${row(124)}.focus()`)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await settled(page, `${row(238)}`)).toBe(true)

  expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

  expect(await page.evaluate(`document.activeElement === ${row(124)} && !!${row(125)}`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  const menu = 'document.querySelector(\'[aria-label="Task 238 options"]\')'

  await page.evaluate(`${menu}.click()`)

  expect(
    await settled(
      page,
      `${menu}.ariaExpanded === 'true' && document.activeElement.role === 'menuitem'`,
    ),
  ).toBe(true)

  await page.press('Escape')

  expect(await settled(page, `${menu}.ariaExpanded === 'false'`)).toBe(true)

  await page.evaluate(`${row(238)}.click()`)

  expect(await settled(page, `${row(238)}.ariaCurrent === 'true'`)).toBe(true)
})

test('filters across all threads without losing search focus or expanding the DOM on view changes', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1200, height: 640 })

  await mount(page)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  await page.evaluate("document.querySelectorAll('aside button')[1].click()")

  expect(await settled(page, `document.activeElement === ${search} && !!${row(2)}`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  const filter = (value: string) =>
    page.evaluate(`(() => {
      const field = ${search}
      field.value = ${JSON.stringify(value)}
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)

  await filter('Task 171')

  expect(await settled(page, `${rows} === 1 && !!${row(171)}`)).toBe(true)

  await filter('')

  expect(
    await settled(
      page,
      `document.activeElement === ${search} && ${row(120)}?.ariaCurrent === 'true'`,
    ),
  ).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  await page.evaluate("document.querySelectorAll('nav button')[1].click()")

  expect(await settled(page, `!${search} && !!${row(1)}`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)

  await page.evaluate("document.querySelectorAll('nav button')[2].click()")

  expect(await settled(page, `${row(359)}?.closest('li').ariaSetSize === '120'`)).toBe(true)

  expect(await page.evaluate(rows)).toBeLessThan(80)
})

test('windows project headings too and preserves collapse, preview permissions and scroll extent', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await mount(page, true)

  const project = 'document.querySelector(\'button[title="Project 124"]\')'

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  expect(
    await page.evaluate("document.querySelectorAll('button[aria-expanded]').length"),
  ).toBeLessThan(80)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight / 2`)

  expect(await settled(page, `${project}?.ariaExpanded === 'true' && !!${row(124)}`)).toBe(true)

  expect(
    await page.evaluate(`${row(124)}.closest('li').querySelector('[aria-haspopup]')`),
  ).toBeNull()

  await page.evaluate(`${project}.focus()`)

  await page.evaluate(`${project}.click()`)

  expect(
    await settled(
      page,
      `document.activeElement === ${project} && ${project}.ariaExpanded === 'false' && !${row(124)}`,
    ),
  ).toBe(true)

  await page.evaluate(`${project}.click()`)

  expect(await settled(page, `${project}.ariaExpanded === 'true' && !!${row(124)}`)).toBe(true)

  expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

  await page.evaluate(`${row(124)}.focus()`)

  await page.evaluate(`${sidebar}.scrollTop = 0`)

  expect(await settled(page, `!!${row(2)} && !${row(119)}`)).toBe(true)

  await page.press('Tab')

  expect(await page.evaluate(`document.activeElement.matches('button[title="Project 125"]')`)).toBe(
    true,
  )
})
