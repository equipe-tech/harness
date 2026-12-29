import type { Page } from 'bloodwright-core/runner'
import { expect, test } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const open = fixturePage(import.meta.resolve('./TerminalView.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'terminal'],
  extraCss: '.terminal-view{width:600px;height:300px}',
})

test.use({ viewport: { width: 700, height: 400 } })

const calls = "JSON.parse(document.body.dataset.calls ?? '[]')"
const writes = `${calls}.filter((call) => call.startsWith('write'))`
const alert = "(document.querySelector('[role=alert]')?.textContent ?? '')"
const terminalFocused = "document.activeElement?.matches('.xterm-helper-textarea')"

const send = (page: Page, name: string) =>
  page.evaluate(`document.dispatchEvent(new Event('${name}'))`)

test('holds early input until the shell starts and says when the screen is behind', async ({
  page,
}) => {
  await open(page)

  await until(page, terminalFocused)

  await page.send('Input.insertText', { text: 'early' })

  await send(page, 'frame')

  await until(page, `${calls}.length === 1`)

  await send(page, 'refuse')

  await until(page, `${alert}.startsWith('Could not start the shell')`)

  await until(page, `${calls}.length === 2`)

  expect(await page.evaluate(calls)).toEqual(['resize', 'resize'])

  await send(page, 'accept')

  await until(page, `${writes}.length > 0 && ${alert} === ''`)

  expect(await page.evaluate(writes)).toEqual(['write 4 early'])

  await send(page, 'interrupt')

  await until(page, `${alert}.startsWith('The screen is not up to date')`)

  await send(page, 'frame')

  await until(page, `${alert} === ''`)
})

test('opens the search from the terminal, steps through the matches and gives the focus back on Escape', async ({
  page,
}) => {
  await open(page)

  await until(page, terminalFocused)

  await send(page, 'needles')

  await until(page, `${calls}.length === 1`)

  const apple = await page.evaluate<boolean>('/mac/i.test(navigator.userAgent)')

  await page.keyboard.press(apple ? 'Meta+f' : 'Control+Shift+f')

  await until(page, "document.activeElement?.matches('.terminal-search input')")

  const search = page.locator('.terminal-search input')
  const matches = page.locator('.terminal-matches')

  await search.type('needle')

  await expect(matches).toHaveText('1 of 3')

  await page.keyboard.press('Enter')

  await expect(matches).toHaveText('2 of 3')

  await page.keyboard.press('Enter')

  await expect(matches).toHaveText('3 of 3')

  await page.keyboard.press('Escape')

  await until(page, terminalFocused)

  await expect(page.locator('.terminal-search')).toHaveCount(0)
})
