import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.schedules.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'lifecycle-views', 'schedules'],
})

const button = (label: string) =>
  `[...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent) === '${label}')`

const requests =
  "document.dispatchEvent(new Event('list-requests')) && document.querySelector('#app').dataset.requests"

test('scheduling a written message stores it, clears the composer and shows when it is sent', async () => {
  const page = await openPage({ width: 1280, height: 713 })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const field = `document.querySelector('message-field[aria-label="Message draft"]')`

  await until(`${field} !== null && ${button('Schedule message')} === undefined`)

  await page.evaluate(`${field}.focus()`)

  await page.cdp('Input.insertText', { text: 'Check the nightly build' })

  await until(`${button('Schedule message')}?.disabled === false`)

  await page.evaluate(`${button('Schedule message')}.click()`)

  await until(`${button('Interval')} !== undefined`)

  await page.evaluate(`${button('Interval')}.click()`)

  await until("document.querySelector('input[type=number]') !== null")

  await until(`${button('Interval')}.hasAttribute('data-checked')`)

  await page.evaluate(`${button('Schedule')}.click()`)

  await until(
    "document.querySelector('.schedule-pill .worker-badge')?.textContent.startsWith('Next')",
  )

  await until(`!${field}.textContent.includes('nightly')`)

  await page.evaluate("document.querySelector('.schedule-pill .worker-badge').click()")

  await until("document.querySelectorAll('.scheduled-row').length === 1")

  await page.evaluate(`${button('Close')}.click()`)

  await until("document.querySelector('.scheduled-list') === null")

  expect(JSON.parse(await page.evaluate<string>(requests))).toMatchObject([
    {
      thread: 'release',
      text: 'Check the nightly build',
      schedule: { _tag: 'Interval', everyMs: 900_000 },
    },
  ])
})
