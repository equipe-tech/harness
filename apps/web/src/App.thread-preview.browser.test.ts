import { expect, test } from 'bun:test'

import { emulateHover, serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(
  import.meta.resolve('./App.thread-preview.browser.fixture.ts'),
  {
    stylesheets: ['tokens', 'styles', 'thread-preview'],
  },
)

const card = "document.querySelector('.thread-preview')"
const usage = "document.querySelector('.usage-trigger')"

const row = (index: number) => `document.querySelector('#thread-row-task-${index}')`

const openSidebar = async () => {
  const page = await openPage({ width: 1280, height: 800 })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const move = (x: number, y: number) =>
    page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  const point = async (index: number, target = '.thread-title') => {
    const [x = 0, y = 0] = await page.evaluate<ReadonlyArray<number>>(
      `(({ left, top, width, height }) => [left + width / 2, top + height / 2])(${row(index)}.querySelector('${target}').getBoundingClientRect())`,
    )

    await move(x, y)
  }

  await until(`${row(2)} !== null && ${usage} !== null`)

  await emulateHover(page, true)

  await move(900, 300)

  return { page, until, point, move }
}

test('one Escape closes the card of a resting mouse and the popover that was already open', async () => {
  const { page, until, point } = await openSidebar()

  await page.evaluate(`${usage}.click()`)

  await until(`${usage}.ariaExpanded === 'true'`)

  await point(2)

  await until(`${card} !== null`)

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' })

  await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape' })

  await until(`${card} === null && ${usage}.ariaExpanded === 'false'`)
})

test('the buttons of a row close the card and keep it closed until the pointer is on the row', async () => {
  const { page, until, point, move } = await openSidebar()

  await point(2)

  await until(`${card} !== null`)

  await point(2, '.row-actions button')

  await until(`${card} === null`)

  await move(900, 300)

  await point(2, '.row-actions button')

  expect(await waitFor(page, `${card} !== null`, 1200)).toBe(false)

  await point(2)

  await until(`${card} !== null`)
})
