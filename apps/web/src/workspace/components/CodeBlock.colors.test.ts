import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./CodeBlock.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const openHeld = (code: string, earlier?: string) =>
  openPage({
    body: `<body class="markdown" style="width:400px" data-hold data-code="${code}"${earlier === undefined ? '' : ` data-earlier="${earlier}"`}>`,
  })

const reply = (page: Bun.WebView) =>
  page.evaluate(`new Promise((resolve) => {
    document.dispatchEvent(new Event('reply'))
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  })`)

const posted = (page: Bun.WebView, count: number) =>
  waitFor(page, `JSON.parse(document.body.dataset.posted ?? '[]').length === ${count}`)

const type = (page: Bun.WebView, code: string) =>
  page.evaluate(`(() => {
    const draft = document.querySelector('textarea')
    draft.value = ${JSON.stringify(code)}
    draft.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

const shows = (page: Bun.WebView, code: string, keywords: number) =>
  waitFor(
    page,
    `document.querySelector('code').textContent === ${JSON.stringify(code)} &&
      document.querySelectorAll('.syntax-keyword').length === ${keywords}`,
  )

test('keeps the current text and earlier colors while a fence outgrows its worker', async () => {
  const page = await openHeld('const a')

  expect(await posted(page, 1)).toBe(true)

  for (const code of ['const a =', 'const a = 1', 'const a = 1\nlet b']) {
    await type(page, code)

    expect(await shows(page, code, 0)).toBe(true)
  }

  await reply(page)

  expect(await shows(page, 'const a = 1\nlet b', 1)).toBe(true)

  expect(await posted(page, 2)).toBe(true)

  await reply(page)

  expect(await shows(page, 'const a = 1\nlet b', 3)).toBe(true)

  await type(page, 'edited\nlet b')

  expect(await shows(page, 'edited\nlet b', 0)).toBe(true)

  expect(await posted(page, 3)).toBe(true)

  expect(await page.evaluate('JSON.parse(document.body.dataset.posted)')).toEqual([
    'const a',
    'const a = 1\nlet b',
    'edited\nlet b',
  ])
})

test('keeps a text selection and the layout when colors arrive or the fence grows', async () => {
  const code = `const long = '${'word '.repeat(30)}'\nconst next = 2`

  const page = await openHeld(code)

  expect(await posted(page, 1)).toBe(true)

  const layout = () =>
    page.evaluate(`(() => {
      const pre = document.querySelector('pre')
      const { width, height } = pre.getBoundingClientRect()
      return { width, height, scroll: pre.scrollWidth, left: pre.scrollLeft }
    })()`)

  const select = (length: number) =>
    page.evaluate(`(() => {
      const { firstChild } = document.createTreeWalker(document.querySelector('code'), 4).nextNode().parentNode
      getSelection().setBaseAndExtent(firstChild, 0, firstChild, ${length})
    })()`)

  const selected = () =>
    page.evaluate(
      "[getSelection().toString(), document.querySelectorAll('.syntax-keyword').length]",
    )

  await page.evaluate("document.querySelector('pre').scrollLeft = 40")

  await select(10)

  const before = await layout()

  await reply(page)

  expect(await selected()).toEqual(['const long', 0])

  await page.evaluate('getSelection().removeAllRanges()')

  expect(await shows(page, code, 4)).toBe(true)

  expect(await layout()).toEqual(before)

  await select(5)

  await type(page, `${code}\nlet last`)

  expect(await posted(page, 2)).toBe(true)

  await reply(page)

  expect(await shows(page, `${code}\nlet last`, 4)).toBe(true)

  expect(await selected()).toEqual(['const', 4])

  await page.evaluate('getSelection().removeAllRanges()')

  expect(await shows(page, `${code}\nlet last`, 5)).toBe(true)
})

test('sends only the newest text of a fence that waited behind another block', async () => {
  const page = await openHeld('let a', 'const earlier = 1')

  expect(await posted(page, 1)).toBe(true)

  await type(page, 'let a = 1')

  await type(page, 'let a = 12')

  await reply(page)

  expect(await posted(page, 2)).toBe(true)

  await reply(page)

  expect(await waitFor(page, "document.querySelectorAll('.syntax-keyword').length === 4")).toBe(
    true,
  )

  expect(await page.evaluate('JSON.parse(document.body.dataset.posted)')).toEqual([
    'const earlier = 1',
    'let a = 12',
  ])
})
