import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { emulateMedia, fixturePage, until } from '../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./terminal-screen.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
  extraCss: '.terminal-screen{width:600px;height:300px}',
})

test.use({ viewport: { width: 700, height: 400 } })

const head =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self'; style-src 'self'\">"

const withoutWebgl = `HTMLCanvasElement.prototype.getContext = new Proxy(HTMLCanvasElement.prototype.getContext, {
  apply: (read, canvas, [kind, ...options]) =>
    kind === 'webgl2' ? null : Reflect.apply(read, canvas, [kind, ...options]),
})`

const openWithoutWebgl = async (page: Page) => {
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: withoutWebgl })

  await open(page, { head, body: '<body data-without-webgl>' })
}

const rows = "Array.from(document.querySelectorAll('.xterm-rows > div'))"

const clickRow = async (page: Page, start: string) => {
  const at = await page.evaluate<{ readonly x: number; readonly y: number }>(`(() => {
    const row = ${rows}.find((row) => row.textContent.startsWith('${start}'))
    const { left, top, height } = row.getBoundingClientRect()
    return { x: left + 3, y: top + height / 2 }
  })()`)

  await page.send('Input.dispatchMouseEvent', { ...at, type: 'mouseMoved' })

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { ...at, type, button: 'left', clickCount: 1 })
  }
}

const openOutput = async (page: Page, output: (cols: number) => string, shown: string) => {
  await openWithoutWebgl(page)

  await until(page, 'document.body.dataset.typed !== undefined')

  const detail = output(Number(await page.evaluate('document.body.dataset.cols')))

  await page.evaluate(
    `document.dispatchEvent(new CustomEvent('output', { detail: ${JSON.stringify(detail)} }))`,
  )

  await until(page, `${rows}.some((row) => row.textContent.startsWith('${shown}'))`)
}

const opens = (page: Page, file: string) => until(page, `document.body.dataset.file === '${file}'`)

test('answers a query of the running program but never one from the replay', async ({ page }) => {
  await open(page, { head })

  await until(page, 'document.body.dataset.typed !== undefined')

  expect(await page.evaluate('document.body.dataset.replayed')).toBe('[]')

  expect(await page.evaluate('Number(document.body.dataset.sized) > 40')).toBe(true)

  expect(await page.evaluate('document.body.dataset.typed')).toBe(String.raw`["\u001b[1;9R"]`)
})

test('keeps the rows styled without WebGL under the content policy', async ({ page }) => {
  await openWithoutWebgl(page)

  await until(page, 'document.body.dataset.typed !== undefined')

  const row = "document.querySelector('.xterm-rows > div')"

  await until(page, `${row}?.textContent.startsWith('replayed')`)

  expect(await page.evaluate(`getComputedStyle(${row}).whiteSpace`)).toBe('pre')
})

test('restyles an open terminal in place, with its text and a new size', async ({ page }) => {
  await openWithoutWebgl(page)

  await until(page, 'document.body.dataset.typed !== undefined')

  await page.evaluate("document.dispatchEvent(new Event('restyle'))")

  const { cols, before } = await page.evaluate<Record<string, string>>(
    '({ ...document.body.dataset })',
  )

  expect(Number(cols) < Number(before)).toBe(true)

  expect(
    await page.evaluate(
      "getComputedStyle(document.querySelector('.terminal-screen')).backgroundColor",
    ),
  ).toBe('rgb(40, 42, 54)')

  await until(
    page,
    "document.querySelector('.xterm-rows > div')?.textContent.startsWith('replayed')",
  )

  await until(
    page,
    "getComputedStyle(document.querySelector('.xterm-rows > div > span')).color === 'rgb(255, 110, 110)'",
  )
})

test('follows the system color scheme without another resize of the shell', async ({ page }) => {
  await openWithoutWebgl(page)

  const scheme = (value: 'light' | 'dark') => emulateMedia(page, { 'prefers-color-scheme': value })

  const paints = (color: string) =>
    until(
      page,
      `getComputedStyle(document.querySelector('.terminal-screen')).backgroundColor === '${color}'`,
    )

  await scheme('light')

  await until(page, 'document.body.dataset.typed !== undefined')

  await page.evaluate("document.dispatchEvent(new Event('recolor'))")

  await paints('rgb(239, 241, 245)')

  await scheme('dark')

  await paints('rgb(30, 30, 46)')

  expect(await page.evaluate('document.body.dataset.resizes')).toBe('1')
})

test('marks each command by its result, finds text and opens a printed path', async ({ page }) => {
  await openWithoutWebgl(page)

  await until(page, 'document.body.dataset.typed !== undefined')

  await page.evaluate("document.dispatchEvent(new Event('commands'))")

  const marks = "Array.from(document.querySelectorAll('.terminal-command'))"

  await until(page, `${marks}.length === 2`)

  expect(
    await page.evaluate(`${marks}.map(({ dataset, title }) => [dataset.result, title])`),
  ).toEqual([
    ['Succeeded', ''],
    ['Failed', 'Exit code 2'],
  ])

  const tops = `${marks}.map((mark) => ${rows}.findIndex((row) => Math.abs(row.getBoundingClientRect().top - mark.getBoundingClientRect().top) < 2))`

  expect(await page.evaluate(`${tops}.map((row) => ${rows}[row]?.textContent.trim())`)).toEqual([
    '~/app',
    '~/app',
  ])

  await page.evaluate("document.dispatchEvent(new Event('find'))")

  await until(page, "document.body.dataset.matches === '0/3'")

  await clickRow(page, 'src/cart.ts')

  await until(page, "document.body.dataset.file === '/work/app/src/cart.ts|12|5'")
})

test('jumps to the nearest command above and below the screen', async ({ page }) => {
  const prompts = ['prompt-one', 'prompt-two', 'prompt-three']
  const tail = Array.from({ length: 60 }, (_, index) => `tail-${index}`).join('\r\n')

  await openOutput(
    page,
    () => prompts.map((name) => `\u001B]133;A\u0007${name}\r\noutput\r\n`).join('') + tail,
    'tail-59',
  )

  const apple = await page.evaluate<boolean>('/mac/i.test(navigator.userAgent)')

  const modifier = apple ? 'Meta' : 'Control+Shift'

  for (const [key, top] of [
    ['ArrowUp', 'prompt-three'],
    ['ArrowUp', 'prompt-two'],
    ['ArrowDown', 'prompt-three'],
  ]) {
    await page.keyboard.press(`${modifier}+${key}`)

    await until(page, `${rows}[0].textContent.trim() === '${top}'`)
  }
})

test('opens a wrapped path from the row where it continues', async ({ page }) => {
  await openOutput(
    page,
    (cols) => `\u001B]7;file://host/work/app\u0007${' '.repeat(cols - 6)}src/cart.ts:12:5`,
    'rt.ts:12:5',
  )

  await clickRow(page, 'rt.ts:12:5')

  await opens(page, '/work/app/src/cart.ts|12|5')
})

test('opens an older path in the directory where it was printed', async ({ page }) => {
  await openOutput(
    page,
    () =>
      '\u001B]7;file://host/work/a\u0007src/old.ts:1:2\r\n\u001B]7;file://host/work/b\u0007src/new.ts:3:4',
    'src/new.ts',
  )

  await clickRow(page, 'src/old.ts')

  await opens(page, '/work/a/src/old.ts|1|2')

  await clickRow(page, 'src/new.ts')

  await opens(page, '/work/b/src/new.ts|3|4')
})

test('marks a command once when its output repeats the shell marks', async ({ page }) => {
  const repeated = '\u001B]133;C\u0007\u001B]133;D;1\u0007'.repeat(20)

  await openOutput(
    page,
    () => `\u001B]133;A\u0007> run\r\n\u001B]133;C\u0007\u001B]133;D;0\u0007${repeated}done`,
    'done',
  )

  const results =
    "Array.from(document.querySelectorAll('.terminal-command'), ({ dataset }) => dataset.result)"

  await until(page, `${results}.length > 0`)

  expect(await page.evaluate(results)).toEqual(['Succeeded'])
})
