import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.palette.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'palette'],
})

const composer = 'document.querySelector(\'message-field[aria-label="Message draft"]\')'
const field = "document.querySelector('.palette-input')"
const rows = "document.querySelectorAll('.palette [role=option]')"
const highlighted = "document.querySelector('.palette [aria-selected=true]')"

const twoFrames =
  'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'

const openPalette = async (width = 1200, threads = 3) => {
  const page = await openPage({
    width,
    height: 640,
    head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
    body: `<body data-threads="${threads}">`,
  })

  const until = async (condition: string, timeout = 5000) =>
    expect([condition, await waitFor(page, condition, timeout)]).toEqual([condition, true])

  const type = (text: string) => page.cdp('Input.insertText', { text })

  const toggle = () =>
    page.evaluate(
      "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }))",
    )

  await until(`${composer} !== null`, 20_000)

  await page.evaluate(`${composer}.focus()`)

  await type('Keep this')

  await toggle()

  await until(`document.activeElement === ${field}`)

  return { page, until, type, toggle }
}

test('keeps 2,000 matches reachable in a bounded list with the highlighted row in view', async () => {
  const { page, until, type } = await openPalette(360, 2000)

  await type('task')

  await until(`${rows}[0]?.ariaSetSize === '2000'`)

  expect(await page.evaluate(`${rows}.length`)).toBeLessThan(60)

  await page.press('ArrowUp')

  await until(`${highlighted}?.ariaPosInSet === '2000'`)

  await until(`(() => {
    const list = document.querySelector('.palette-list').getBoundingClientRect()
    const row = ${highlighted}.getBoundingClientRect()
    return row.height > 0 && row.top >= list.top && row.bottom <= list.bottom
  })()`)

  expect(
    await page.evaluate(
      `[${rows}.length < 60, document.documentElement.scrollWidth <= innerWidth]`,
    ),
  ).toEqual([true, true])
})

test('returns the focus and the draft to the composer when it closes', async () => {
  const { until, page } = await openPalette()

  await page.press('Escape')

  await until(`${field} === null && document.activeElement === ${composer}`)

  expect(await page.evaluate(`${composer}.textContent`)).toBe('Keep this')
})

test.each([
  ['rename', `document.activeElement.ariaLabel === 'Rename Task 0'`],
  ['choose model', `document.activeElement.closest('.menu-model') !== null`],
  ['delete', `document.activeElement.closest('[role=alertdialog]') !== null`],
])('leaves the focus where the %s command moves it', async (query, focused) => {
  const { until, page, type } = await openPalette()

  await type(query)

  await page.press('Enter')

  await until(`${field} === null && ${focused}`)

  await page.evaluate(twoFrames)

  expect(await page.evaluate(focused)).toBe(true)
})

test('finds a project without threads', async () => {
  const { until, type } = await openPalette()

  await type('empty')

  await until(`${highlighted}?.title === 'empty-project'`)
})

test('rename reaches its field on a narrow window that the environment panel covers', async () => {
  const { until, page, type, toggle } = await openPalette(360)

  await type('environment')

  await page.press('Enter')

  await until("document.querySelector('.worker-dock') !== null")

  await toggle()

  await until(`document.activeElement === ${field}`)

  await type('rename')

  await page.press('Enter')

  await until(`document.activeElement.ariaLabel === 'Rename Task 0'`)
})

const list = "document.querySelector('.palette-list')"

test('the pointer highlights a partly visible row without scrolling the list', async () => {
  const { until, page, type } = await openPalette(1200, 100)

  await type('task')

  await until(`${rows}[0]?.ariaSetSize === '100'`)

  await page.evaluate(`${list}.scrollTop = 1000`)

  await until(`[...${rows}].some((row) => row.ariaPosInSet === '30')`)

  const [x = 0, y = 0] = String(
    await page.evaluate(
      `(({ left, top }) => left + 40 + ' ' + (top + 4))(${list}.getBoundingClientRect())`,
    ),
  )
    .split(' ')
    .map(Number)

  await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  await until(`Number(${highlighted}?.ariaPosInSet) > 20`)

  await page.evaluate(twoFrames)

  expect(await page.evaluate(`${list}.scrollTop`)).toBe(1000)
})

test('an edit that keeps the same matches shows the first one again', async () => {
  const { until, page, type } = await openPalette(1200, 100)

  await type('task')

  await until(`${rows}[0]?.ariaSetSize === '100'`)

  await page.evaluate(`${list}.scrollTop = 1000`)

  await page.evaluate(twoFrames)

  await type(' ')

  await until(`${field}.value === 'task ' && ${list}.scrollTop === 0`)
})
