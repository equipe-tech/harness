import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./terminal-screen.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
  extraCss: '.terminal-screen{width:600px;height:300px}',
})

const head =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self'; style-src 'self'\">"

const rows = "Array.from(document.querySelectorAll('.xterm-rows > div'))"

const clickRow = (page: Bun.WebView, start: string) =>
  page.evaluate(`(() => {
    const row = ${rows}.find((row) => row.textContent.startsWith('${start}'))
    const { left, top, height } = row.getBoundingClientRect()
    const at = { clientX: left + 3, clientY: top + height / 2, bubbles: true, button: 0 }
    const screen = document.querySelector('.xterm-screen')
    for (const type of ['mousemove', 'mousedown', 'mouseup']) screen.dispatchEvent(new MouseEvent(type, at))
  })()`)

const openOutput = async (output: (cols: number) => string, shown: string) => {
  const page = await openPage({ width: 700, height: 404, head, body: '<body data-without-webgl>' })

  expect(await waitFor(page, 'document.body.dataset.typed !== undefined')).toBe(true)

  const detail = output(Number(await page.evaluate('document.body.dataset.cols')))

  await page.evaluate(
    `document.dispatchEvent(new CustomEvent('output', { detail: ${JSON.stringify(detail)} }))`,
  )

  expect(await waitFor(page, `${rows}.some((row) => row.textContent.startsWith('${shown}'))`)).toBe(
    true,
  )

  return page
}

const opens = (page: Bun.WebView, file: string) =>
  waitFor(page, `document.body.dataset.file === '${file}'`)

const dragRows = async (page: Bun.WebView, from: number, to: number, cells: number) => {
  const { left, top, width, height } = await page.evaluate<DOMRect>(
    "document.querySelector('.xterm-screen').getBoundingClientRect().toJSON()",
  )

  const cols = Number(await page.evaluate('document.body.dataset.cols'))

  const count = Number(await page.evaluate(`${rows}.length`))

  const y = (row: number) => top + (row - 0.5) * (height / count)

  const mouse = (type: string, x: number, at: number) =>
    page.cdp('Input.dispatchMouseEvent', {
      type,
      x,
      y: at,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })

  await mouse('mousePressed', left + 1, y(from))

  await mouse('mouseMoved', left + (width / cols) * cells, y(to))

  await mouse('mouseReleased', left + (width / cols) * cells, y(to))
}

const selects = async (page: Bun.WebView, selection: ReadonlyArray<unknown> | null) => {
  const expected = JSON.stringify(selection)

  const found = await waitFor(
    page,
    `document.body.dataset.selection === ${JSON.stringify(expected)}`,
  )

  expect([found, await page.evaluate('document.body.dataset.selection')]).toEqual([true, expected])
}

test('a selection joins wrapped rows, drops trailing spaces and keeps wide characters', async () => {
  const page = await openOutput((cols) => `${'a'.repeat(cols)}bc   \r\n\r\n日本語 ok   \r\n`, 'aaa')

  const cols = Number(await page.evaluate('document.body.dataset.cols'))

  await dragRows(page, 1, 4, 20)

  await selects(page, [`${'a'.repeat(cols)}bc\n\n日本語 ok`, 1, 4])
})

test('a selection stays while output repaints the same text and ends when the text changes', async () => {
  const page = await openOutput(() => 'one\r\n* Working |', 'one')

  const write = (output: string) =>
    page.evaluate(
      `document.dispatchEvent(new CustomEvent('append', { detail: ${JSON.stringify(output)} }))`,
    )

  await dragRows(page, 2, 2, 20)

  await selects(page, ['* Working |', 2, 2])

  await write('\r\u001B[2K* Working |')

  expect(await waitFor(page, "document.body.dataset.appended === '1'")).toBe(true)

  await selects(page, ['* Working |', 2, 2])

  await write('\r\u001B[2K* Working /')

  await selects(page, null)
})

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

  expect(
    await waitFor(
      page,
      "getComputedStyle(document.querySelector('.xterm-rows > div > span')).color === 'rgb(255, 110, 110)'",
    ),
  ).toBe(true)
})

test('follows the system color scheme without another resize of the shell', async () => {
  const page = await openPage({ width: 700, height: 403, head, body: '<body data-without-webgl>' })

  const scheme = (value: 'light' | 'dark') =>
    page.cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    })

  const paints = (color: string) =>
    waitFor(
      page,
      `getComputedStyle(document.querySelector('.terminal-screen')).backgroundColor === '${color}'`,
    )

  await scheme('light')

  expect(await waitFor(page, 'document.body.dataset.typed !== undefined')).toBe(true)

  await page.evaluate("document.dispatchEvent(new Event('recolor'))")

  expect(await paints('rgb(239, 241, 245)')).toBe(true)

  await scheme('dark')

  expect(await paints('rgb(30, 30, 46)')).toBe(true)

  expect(await page.evaluate('document.body.dataset.resizes')).toBe('1')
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

  const tops = `${marks}.map((mark) => ${rows}.findIndex((row) => Math.abs(row.getBoundingClientRect().top - mark.getBoundingClientRect().top) < 2))`

  expect(await page.evaluate(`${tops}.map((row) => ${rows}[row]?.textContent.trim())`)).toEqual([
    '~/app',
    '~/app',
  ])

  await page.evaluate("document.dispatchEvent(new Event('find'))")

  expect(await waitFor(page, "document.body.dataset.matches === '0/3'")).toBe(true)

  await clickRow(page, 'src/cart.ts')

  expect(await waitFor(page, "document.body.dataset.file === '/work/app/src/cart.ts|12|5'")).toBe(
    true,
  )
})

test('jumps to the nearest command above and below the screen', async () => {
  const prompts = ['prompt-one', 'prompt-two', 'prompt-three']
  const tail = Array.from({ length: 60 }, (_, index) => `tail-${index}`).join('\r\n')

  const page = await openOutput(
    () => prompts.map((name) => `\u001B]133;A\u0007${name}\r\noutput\r\n`).join('') + tail,
    'tail-59',
  )

  for (const [key, top] of [
    ['ArrowUp', 'prompt-three'],
    ['ArrowUp', 'prompt-two'],
    ['ArrowDown', 'prompt-three'],
  ]) {
    await page.evaluate(`(() => {
      const apple = /mac/i.test(navigator.userAgent)
      document.querySelector('.xterm-helper-textarea').dispatchEvent(new KeyboardEvent('keydown', {
        key: '${key}', metaKey: apple, ctrlKey: !apple, shiftKey: !apple, bubbles: true, cancelable: true,
      }))
    })()`)

    expect(await waitFor(page, `${rows}[0].textContent.trim() === '${top}'`)).toBe(true)
  }
})

test('opens a wrapped path from the row where it continues', async () => {
  const page = await openOutput(
    (cols) => `\u001B]7;file://host/work/app\u0007${' '.repeat(cols - 6)}src/cart.ts:12:5`,
    'rt.ts:12:5',
  )

  await clickRow(page, 'rt.ts:12:5')

  expect(await opens(page, '/work/app/src/cart.ts|12|5')).toBe(true)
})

test('opens an older path in the directory where it was printed', async () => {
  const page = await openOutput(
    () =>
      '\u001B]7;file://host/work/a\u0007src/old.ts:1:2\r\n\u001B]7;file://host/work/b\u0007src/new.ts:3:4',
    'src/new.ts',
  )

  await clickRow(page, 'src/old.ts')

  expect(await opens(page, '/work/a/src/old.ts|1|2')).toBe(true)

  await clickRow(page, 'src/new.ts')

  expect(await opens(page, '/work/b/src/new.ts|3|4')).toBe(true)
})

test('marks a command once when its output repeats the shell marks', async () => {
  const repeated = '\u001B]133;C\u0007\u001B]133;D;1\u0007'.repeat(20)

  const page = await openOutput(
    () => `\u001B]133;A\u0007> run\r\n\u001B]133;C\u0007\u001B]133;D;0\u0007${repeated}done`,
    'done',
  )

  const results =
    "Array.from(document.querySelectorAll('.terminal-command'), ({ dataset }) => dataset.result)"

  expect(await waitFor(page, `${results}.length > 0`)).toBe(true)

  expect(await page.evaluate(results)).toEqual(['Succeeded'])
})
