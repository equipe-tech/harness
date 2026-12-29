import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./App.side-chats.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'thread-preview'],
})

const card = "document.querySelector('.thread-preview')"
const usage = "document.querySelector('.usage-trigger')"

const openRow = async () => {
  const page = await openPage({ width: 1280, height: 800 })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const point = async (target: string) => {
    const [x = 0, y = 0] = await page.evaluate<ReadonlyArray<number>>(
      `(({ left, top, width, height }) => [left + width / 2, top + height / 2])(document.querySelector('#thread-row-other ${target}').getBoundingClientRect())`,
    )

    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  }

  const leave = () => page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 300 })

  await until(`document.querySelector('#thread-row-other') !== null && ${usage} !== null`)

  await leave()

  return { page, until, point, leave }
}

test('one Escape closes the card of a resting mouse and the popover that was already open', async () => {
  const { page, until, point } = await openRow()

  await page.evaluate("document.dispatchEvent(new Event('finish-parent'))")

  await until(`document.querySelector('[aria-label="Stop run"]') === null`)

  await page.evaluate(`${usage}.click()`)

  await until(`${usage}.ariaExpanded === 'true'`)

  await point('.thread-title')

  await until(`${card} !== null`)

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape' })

  await until(`${card} === null && ${usage}.ariaExpanded === 'false'`)
})

test('the buttons of a row close the card and keep it closed until the pointer is on the row', async () => {
  const { page, until, point, leave } = await openRow()

  await point('.thread-title')

  await until(`${card} !== null`)

  await point('.row-actions button')

  await until(`${card} === null`)

  await leave()

  await point('.row-actions button')

  expect(await waitFor(page, `${card} !== null`, 1200)).toBe(false)

  await point('.thread-title')

  await until(`${card} !== null`)
})
