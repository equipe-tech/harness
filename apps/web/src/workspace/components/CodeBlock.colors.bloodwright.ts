import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./CodeBlock.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

test.use({ viewport: { width: 800, height: 600 } })

const openHeld = (page: Page, code: string, earlier?: string) =>
  open(page, {
    body: `<body class="markdown" style="width:400px" data-hold data-code="${code}"${earlier === undefined ? '' : ` data-earlier="${earlier}"`}>`,
  })

const reply = (page: Page) =>
  page.evaluate(`new Promise((resolve) => {
    document.dispatchEvent(new Event('reply'))
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  })`)

const posted = (page: Page, count: number) =>
  until(page, `JSON.parse(document.body.dataset.posted ?? '[]').length === ${count}`)

const type = (page: Page, code: string) => page.locator('textarea').fill(code)

const shows = (page: Page, code: string, keywords: number) =>
  until(
    page,
    `document.querySelector('code').textContent === ${JSON.stringify(code)} &&
      document.querySelectorAll('.syntax-keyword').length === ${keywords}`,
  )

test('keeps the current text and earlier colors while a fence outgrows its worker', async ({
  page,
}) => {
  await openHeld(page, 'const a')

  await posted(page, 1)

  for (const code of ['const a =', 'const a = 1', 'const a = 1\nlet b']) {
    await type(page, code)

    await shows(page, code, 0)
  }

  await reply(page)

  await shows(page, 'const a = 1\nlet b', 1)

  await posted(page, 2)

  await reply(page)

  await shows(page, 'const a = 1\nlet b', 3)

  await type(page, 'edited\nlet b')

  await shows(page, 'edited\nlet b', 0)

  await posted(page, 3)

  expect(await page.evaluate('JSON.parse(document.body.dataset.posted)')).toEqual([
    'const a',
    'const a = 1\nlet b',
    'edited\nlet b',
  ])
})

test('keeps a text selection and the layout when colors arrive or the fence grows', async ({
  page,
}) => {
  const code = `const long = '${'word '.repeat(30)}'\nconst next = 2`

  await openHeld(page, code)

  await posted(page, 1)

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

  await shows(page, code, 4)

  expect(await layout()).toEqual(before)

  await select(5)

  await page.evaluate(`(() => {
    const draft = document.querySelector('textarea')
    draft.value = ${JSON.stringify(`${code}\nlet last`)}
    draft.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

  await posted(page, 2)

  await reply(page)

  await shows(page, `${code}\nlet last`, 4)

  expect(await selected()).toEqual(['const', 4])

  await page.evaluate('getSelection().removeAllRanges()')

  await shows(page, `${code}\nlet last`, 5)
})

test('sends only the newest text of a fence that waited behind another block', async ({ page }) => {
  await openHeld(page, 'let a', 'const earlier = 1')

  await posted(page, 1)

  await type(page, 'let a = 1')

  await type(page, 'let a = 12')

  await reply(page)

  await posted(page, 2)

  await reply(page)

  await until(page, "document.querySelectorAll('.syntax-keyword').length === 4")

  expect(await page.evaluate('JSON.parse(document.body.dataset.posted)')).toEqual([
    'const earlier = 1',
    'let a = 12',
  ])
})
