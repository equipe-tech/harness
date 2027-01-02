import { expect, test } from 'bun:test'

import { element, focused, heading, mounted } from '../../App.room-page.fixture.ts'
import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./Sidebar.window.fixture.ts'), {
  stylesheets: [
    'tokens',
    'styles',
    'sidebar-drag',
    'sidebar-selection',
    'bulk-threads',
    'lifecycle-views',
    'sidebar-channel',
  ],
})

const sidebar = "document.getElementById('workspace-sidebar')"
const channel = (team: number) => `document.querySelector('[aria-label="Room for Team ${team}"]')`
const member = (index: number) => `document.querySelector('#thread-row-entry-${index} .thread-row')`

const openChannels = () => openPage({ width: 360, height: 640, body: '<body data-channels>' })

test('keeps the scroll extent and a bounded list with channels of both heights', async () => {
  const page = await openChannels()

  expect(await waitFor(page, `!!${channel(0)} && !!${channel(1)}`)).toBe(true)

  expect(await page.evaluate(`[${channel(0)}.offsetHeight, ${channel(1)}.offsetHeight]`)).toEqual([
    48, 32,
  ])

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  for (const [share, team] of [
    ['0.5', 44],
    ['1', 99],
  ] as const) {
    await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight * ${share}`)

    expect(await waitFor(page, `!!${channel(team)}`)).toBe(true)

    expect(await page.evaluate(`${sidebar}.scrollHeight`)).toBe(extent)

    expect(
      await page.evaluate("document.querySelectorAll('.channel-row, .thread-row').length"),
    ).toBeLessThan(80)
  }
})

test('lines the channel up with the members and reaches the first one with the Tab key', async () => {
  const page = await openChannels()

  expect(await waitFor(page, `!!${channel(1)} && !!${member(2)}`)).toBe(true)

  const edges = (row: string) =>
    page.evaluate(`(({ left, right }) => [left, right])(${row}.getBoundingClientRect())`)

  expect(await edges(channel(1))).toEqual(await edges(member(2)))

  const trunk = (entry: string) =>
    page.evaluate(
      `${entry}.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(${entry}, '::before').left)`,
    )

  expect(await trunk(`${channel(1)}.parentElement`)).toBe(await trunk(`${member(2)}.closest('li')`))

  expect(await page.evaluate(`${sidebar}.scrollWidth <= ${sidebar}.clientWidth`)).toBe(true)

  await page.evaluate(`${channel(1)}.focus()`)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `!!${channel(99)}`)).toBe(true)

  await page.press('Tab')

  expect(await page.evaluate(`document.activeElement === ${member(2)}`)).toBe(true)
})

const groupByStatus = async (page: Bun.WebView) => {
  await page.evaluate('document.querySelector(\'[aria-label="View options"]\').click()')

  const status = `[...document.querySelectorAll('[role=menuitem]')].find(({ textContent }) => textContent === 'Group by status')`

  expect(await waitFor(page, `!!${status}`)).toBe(true)

  await page.evaluate(`${status}.click()`)
}

test('bounds the channels of the status list and keeps its extent', async () => {
  const page = await openChannels()

  expect(await waitFor(page, `!!${channel(1)}`)).toBe(true)

  await groupByStatus(page)

  expect(await waitFor(page, `!!${channel(0)} && !${channel(1)}`)).toBe(true)

  await page.evaluate(`${sidebar}.scrollTop = 0`)

  const extent = await page.evaluate(`${sidebar}.scrollHeight`)

  const channels = "document.querySelectorAll('.channel-row').length"

  expect(await page.evaluate(channels)).toBeLessThan(40)

  await page.evaluate(`${channel(0)}.focus()`)

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `!!${member(238)}`)).toBe(true)

  expect(
    await page.evaluate(`[${sidebar}.scrollHeight, document.activeElement === ${channel(0)}]`),
  ).toEqual([extent, true])

  expect(await page.evaluate(channels)).toBeLessThan(40)

  await page.press('Tab')

  expect(await page.evaluate('document.activeElement.ariaLabel')).toBe('Room for Team 102')
})

test.each([false, true])(
  'returns focus to the channel that opened the panel, by status %p',
  async (byStatus) => {
    const { page, click, until } = await mounted(1440, '<body data-board>')

    await (byStatus ? groupByStatus(page) : undefined)

    const opener = '[aria-label="Room for Checkout"]'

    await click(opener)

    await until(focused(heading))

    await click('[aria-label="Close the room panel"]')

    await until(`${focused(opener)} && ${element(opener)}.ariaPressed === 'false'`)
  },
)
