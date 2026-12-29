import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./Sidebar.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'bulk-threads', 'group-looks', 'lifecycle-views'],
})

const status = 'document.querySelector(\'[aria-label^="Open Task 0 in Release"]\')'
const newChat = 'document.querySelector(\'[aria-label="New chat in Release"]\')'
const options = 'document.querySelector(\'[aria-label="Group options for Release"]\')'
const heading = `${status}.closest('.thread-group-heading')`
const toggle = `${heading}.querySelector('.project-row')`
const count = `${heading}.querySelector('.sidebar-count')`

const center = (element: string) => `(() => {
  const { x, y, width, height } = ${element}.getBoundingClientRect()

  return { x: x + width / 2, y: y + height / 2 }
})()`

const trailing = `[
  ${count}.checkVisibility({ visibilityProperty: true }),
  getComputedStyle(${options}).opacity,
]`

const slot = `(() => {
  const { x, y } = ${center(status)}
  const target = document.elementFromPoint(x, y)?.closest('button')

  return [getComputedStyle(${status}).opacity, getComputedStyle(${newChat}).opacity, target?.ariaLabel?.split(' ')[0]]
})()`

const openGroup = async (hover: boolean) => {
  const page = await openPage({ width: 1000, height: 640, body: '<body data-grouped>' })

  await page.evaluate(`(() => {
    for (const rule of Array.from(document.styleSheets).flatMap((sheet) => Array.from(sheet.cssRules))) {
      if (rule.media?.mediaText === '(hover: hover) and (pointer: fine)') rule.media.mediaText = '${hover ? 'all' : 'not all'}'
      else if (rule.media?.mediaText === '(hover: none)') rule.media.mediaText = '${hover ? 'not all' : 'all'}'
    }
  })()`)

  const sidebar = "document.getElementById('workspace-sidebar')"

  await page.evaluate(`${sidebar}.scrollTop = ${sidebar}.scrollHeight`)

  expect(await waitFor(page, `!!${status} && !!${newChat}`)).toBe(true)

  await page.evaluate(`${status}.scrollIntoView({ block: 'center' })`)

  const point = (element: string) =>
    page.evaluate<{ readonly x: number; readonly y: number }>(center(element))

  const move = (to: { readonly x: number; readonly y: number }) =>
    page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to })

  const press = async (element: string) => {
    const mouse = { ...(await point(element)), button: 'left', clickCount: 1 }

    await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse })

    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse })
  }

  await move({ x: 900, y: 320 })

  expect(await waitFor(page, `!${heading}.matches(':hover')`)).toBe(true)

  return { page, point, move, press }
}

test('swaps the group status and count for New chat and options without moving New chat', async () => {
  const { page, point, move } = await openGroup(true)

  expect(await waitFor(page, `${slot}[2] === 'New'`)).toBe(true)

  expect(await page.evaluate(slot)).toEqual(['1', '0', 'New'])

  expect(await page.evaluate(trailing)).toEqual([true, '0'])

  const resting = await point(newChat)

  await move(await point(count))

  expect(await waitFor(page, `getComputedStyle(${newChat}).opacity === '1'`)).toBe(true)

  expect(await page.evaluate(slot)).toEqual(['0', '1', 'New'])

  expect(await page.evaluate(trailing)).toEqual([false, '1'])

  expect(await point(newChat)).toEqual(resting)
})

test('shows the focused group control to the keyboard without a pointer', async () => {
  const { page } = await openGroup(true)

  await page.evaluate(`${toggle}.focus()`)

  await page.press('Tab')

  expect(await page.evaluate(`document.activeElement === ${status}`)).toBe(true)

  expect(await page.evaluate(slot)).toEqual(['1', '0', 'Open'])

  await page.press('Tab')

  expect(await page.evaluate(`document.activeElement === ${newChat}`)).toBe(true)

  expect(await page.evaluate(slot)).toEqual(['0', '1', 'New'])

  expect(await page.evaluate(trailing)).toEqual([true, '0'])

  await page.press('Tab')

  expect(
    await page.evaluate(
      `[document.activeElement === ${options}, ${heading}.matches(':hover'), ${options}.ariaExpanded]`,
    ),
  ).toEqual([true, false, 'false'])

  expect(await page.evaluate(trailing)).toEqual([false, '1'])

  await page.evaluate(`${options}.blur()`)

  await page.evaluate(`${newChat}.disabled = true`)

  expect(await page.evaluate(slot)).toEqual(['1', '0', 'Open'])
})

test('keeps the options button in place of the count while its menu is open', async () => {
  const { page, point, move, press } = await openGroup(true)

  await move(await point(options))

  await press(options)

  expect(await waitFor(page, `${options}.ariaExpanded === 'true'`)).toBe(true)

  await move({ x: 900, y: 320 })

  expect(await waitFor(page, `!${heading}.matches(':hover')`)).toBe(true)

  expect(await page.evaluate(`${options}.matches(':focus-visible')`)).toBe(false)

  expect(await page.evaluate(`${options}.ariaExpanded`)).toBe('true')

  expect(await page.evaluate(trailing)).toEqual([false, '1'])
})

test('collapses the group from its count and opens its options beside it on a touch screen', async () => {
  const { page, press } = await openGroup(false)

  expect(await page.evaluate(trailing)).toEqual([true, '1'])

  expect(await page.evaluate(`${toggle}.ariaExpanded`)).toBe('true')

  await press(count)

  expect(await waitFor(page, `${toggle}.ariaExpanded === 'false'`)).toBe(true)

  await press(options)

  expect(await waitFor(page, `${options}.ariaExpanded === 'true'`)).toBe(true)

  expect(await page.evaluate(`${toggle}.ariaExpanded`)).toBe('false')
})
