import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.message-edit.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
})

const field = 'document.querySelector(\'message-field[aria-label="Message draft"]\')'

const named = (label: string, within = 'document') =>
  `[...${within}.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent) === '${label}')`

const firstMessage = 'document.querySelector(\'[data-entry="1"]\')'
const tray = "document.querySelector('.message-edit')"

test('moves the message into the focused composer with its chip and returns the draft on cancel', async () => {
  const page = await openPage({ width: 1100, height: 800 })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const click = async (button: string) => {
    await until(`${button} !== undefined`)

    await page.evaluate(`${button}.click()`)
  }

  await until(`${field} !== null && ${firstMessage} !== null`)

  await page.evaluate(`${field}.focus()`)

  await page.cdp('Input.insertText', { text: 'Half a thought' })

  await click(named('Edit from here', firstMessage))

  await click(named('Edit message'))

  await until(`${tray} !== null && ${field}.contains(document.activeElement)`)

  await until(`/^Audit .*list every rounding rule\\.$/su.test(${field}.textContent)`)

  await until(`${field}.querySelector('[data-reference="file"]') !== null`)

  await click(named('Cancel', tray))

  await until(`${tray} === null && ${field}.textContent === 'Half a thought'`)
})
