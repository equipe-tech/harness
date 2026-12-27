import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./terminal-screen.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
  extraCss: '.terminal-screen{width:600px;height:300px}',
})

const head =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self'; style-src 'self'\">"

test('answers a query of the running program but never one from the replay', async () => {
  const page = await openPage({ width: 700, height: 400, head })

  expect(await waitFor(page, 'document.body.dataset.typed !== undefined')).toBe(true)

  expect(await page.evaluate('document.body.dataset.replayed')).toBe('[]')

  expect(Number(await page.evaluate('document.body.dataset.sized'))).toBeGreaterThan(40)

  expect(await page.evaluate('document.body.dataset.typed')).toBe(String.raw`["\u001b[1;9R"]`)
})

test('keeps the rows styled without WebGL under the content policy', async () => {
  const page = await openPage({ width: 700, height: 401, head, body: '<body data-without-webgl>' })

  expect(await waitFor(page, 'document.body.dataset.typed !== undefined')).toBe(true)

  const row = "document.querySelector('.xterm-rows > div')"

  expect(await waitFor(page, `${row}?.textContent.startsWith('replayed')`)).toBe(true)

  expect(await page.evaluate(`getComputedStyle(${row}).whiteSpace`)).toBe('pre')
})

test('restyles an open terminal in place, with its text and a new size', async () => {
  const page = await openPage({ width: 700, height: 402, head, body: '<body data-without-webgl>' })

  expect(await waitFor(page, 'document.body.dataset.typed !== undefined')).toBe(true)

  await page.evaluate("document.dispatchEvent(new Event('restyle'))")

  const { cols, before } = await page.evaluate<Record<string, string>>(
    '({ ...document.body.dataset })',
  )

  expect(Number(cols)).toBeLessThan(Number(before))

  expect(
    await page.evaluate(
      "getComputedStyle(document.querySelector('.terminal-screen')).backgroundColor",
    ),
  ).toBe('rgb(40, 42, 54)')

  expect(
    await waitFor(
      page,
      "document.querySelector('.xterm-rows > div')?.textContent.startsWith('replayed')",
    ),
  ).toBe(true)
})

test('marks each command by its result, finds text and opens a printed path', async () => {
  const page = await openPage({ width: 700, height: 403, head, body: '<body data-without-webgl>' })

  expect(await waitFor(page, 'document.body.dataset.typed !== undefined')).toBe(true)

  await page.evaluate("document.dispatchEvent(new Event('commands'))")

  const marks = "Array.from(document.querySelectorAll('.terminal-command'))"

  expect(await waitFor(page, `${marks}.length === 2`)).toBe(true)

  expect(
    await page.evaluate(`${marks}.map(({ dataset, title }) => [dataset.result, title])`),
  ).toEqual([
    ['Succeeded', ''],
    ['Failed', 'Exit code 2'],
  ])

  const rows = "Array.from(document.querySelectorAll('.xterm-rows > div'))"
  const tops = `${marks}.map((mark) => ${rows}.findIndex((row) => Math.abs(row.getBoundingClientRect().top - mark.getBoundingClientRect().top) < 2))`

  expect(await page.evaluate(`${tops}.map((row) => ${rows}[row]?.textContent.trim())`)).toEqual([
    '~/app',
    '~/app',
  ])

  await page.evaluate("document.dispatchEvent(new Event('find'))")

  expect(await waitFor(page, "document.body.dataset.matches === '0/3'")).toBe(true)

  await page.evaluate(`(() => {
    const row = ${rows}.find((row) => row.textContent.startsWith('src/cart.ts'))
    const { left, top, height } = row.getBoundingClientRect()
    const at = { clientX: left + 20, clientY: top + height / 2, bubbles: true, button: 0 }
    const screen = document.querySelector('.xterm-screen')
    for (const type of ['mousemove', 'mousedown', 'mouseup']) screen.dispatchEvent(new MouseEvent(type, at))
  })()`)

  expect(await waitFor(page, "document.body.dataset.file === '/work/app/src/cart.ts|12|5'")).toBe(
    true,
  )
})
