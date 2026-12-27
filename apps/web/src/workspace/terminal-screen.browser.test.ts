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
