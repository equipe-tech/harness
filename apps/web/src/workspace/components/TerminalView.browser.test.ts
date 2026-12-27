import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./TerminalView.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
  extraCss: '.terminal-view{width:600px;height:300px}',
})

const calls = "JSON.parse(document.body.dataset.calls ?? '[]')"
const writes = `${calls}.filter((call) => call.startsWith('write'))`
const alert = "(document.querySelector('[role=alert]')?.textContent ?? '')"

const send = (page: Bun.WebView, name: string) =>
  page.evaluate(`document.dispatchEvent(new Event('${name}'))`)

test('holds early input until the shell starts and says when the screen is behind', async () => {
  const page = await openPage({ width: 700, height: 400 })

  expect(await waitFor(page, "document.activeElement?.matches('.xterm-helper-textarea')")).toBe(
    true,
  )

  await page.type('early')

  await send(page, 'frame')

  expect(await waitFor(page, `${calls}.length === 1`)).toBe(true)

  await send(page, 'refuse')

  expect(await waitFor(page, `${alert}.startsWith('Could not start the shell')`)).toBe(true)

  expect(await waitFor(page, `${calls}.length === 2`)).toBe(true)

  expect(await page.evaluate(calls)).toEqual(['resize', 'resize'])

  await send(page, 'accept')

  expect(await waitFor(page, `${writes}.length > 0 && ${alert} === ''`)).toBe(true)

  expect(await page.evaluate(writes)).toEqual(['write 4 early'])

  await send(page, 'interrupt')

  expect(await waitFor(page, `${alert}.startsWith('The screen is not up to date')`)).toBe(true)

  await send(page, 'frame')

  expect(await waitFor(page, `${alert} === ''`)).toBe(true)
})
