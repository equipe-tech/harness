import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ControlTooltip.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'control-tooltip'],
  extraCss: 'main{display:flex;justify-content:space-between;padding-top:200px}',
})

const tooltip = "document.querySelector('.control-tooltip-positioner')"

const shows = (text: string) =>
  `${tooltip}.textContent === '${text}' && ${tooltip}.matches(':popover-open') === ${text !== ''}`

const next = "document.getElementById('next')"
const held = "document.getElementById('held')"
const options = "document.querySelector('[aria-label=Options]')"
const shortcut = 'Next in queueAltShift↓'

type Point = { readonly x: number; readonly y: number }

const centre = (page: Bun.WebView, element: string) =>
  page.evaluate<Point>(`(() => {
    const { x, y, width, height } = ${element}.getBoundingClientRect()

    return { x: x + width / 2, y: y + height / 2 }
  })()`)

const openControls = async () => {
  const page = await openPage({ width: 360, height: 640 })

  expect(await waitFor(page, `!!${options}`)).toBe(true)

  const hover = async (element: string, drag = {}) =>
    page.cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      ...(await centre(page, element)),
      ...drag,
    })

  const press = async (element: string) => {
    const mouse = { ...(await centre(page, element)), button: 'left', clickCount: 1 }

    await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse })

    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse })
  }

  return { page, hover, press }
}

test('names a hovered control beside it, inside a narrow screen, even when it is disabled', async () => {
  const { page, hover } = await openControls()

  await hover(next)

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  expect(
    await page.evaluate(`(() => {
      const shown = ${tooltip}.getBoundingClientRect()
      const control = ${next}.getBoundingClientRect()

      return [
        shown.width > 0 && shown.height > 0,
        shown.left >= 0,
        shown.right <= innerWidth,
        shown.bottom <= control.top,
      ]
    })()`),
  ).toEqual([true, true, true, true])

  await hover(held)

  expect(await waitFor(page, shows('Run is open'))).toBe(true)

  await hover('document.body')

  expect(await waitFor(page, shows(''))).toBe(true)
})

const escapes = (count: number) =>
  `document.querySelector('main').dataset.escapes === '${count}' && ${shows('')}`

test('closes with the same Escape that reaches the app, after a hover or Tab', async () => {
  const { page, hover } = await openControls()

  await hover(next)

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, escapes(1))).toBe(true)

  await page.press('Tab')

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, escapes(2))).toBe(true)
})

test('leaves with its dialog, on one Escape or when the control goes away', async () => {
  const { page, hover, press } = await openControls()

  const close = "document.getElementById('close')"
  const closed = `!${close}?.checkVisibility() && ${shows('')}`

  await press("document.getElementById('open-dialog')")

  expect(await waitFor(page, `${close}?.checkVisibility() === true`)).toBe(true)

  await hover(close)

  expect(await waitFor(page, shows('Close dialog'))).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, closed)).toBe(true)

  await press("document.getElementById('open-dialog')")

  expect(await waitFor(page, "document.activeElement.id === 'name'")).toBe(true)

  await page.press('Tab')

  expect(await waitFor(page, shows('Close dialog'))).toBe(true)

  await page.evaluate(`${close}.click()`)

  expect(await waitFor(page, closed)).toBe(true)
})

test('stays closed over an open popover and for a touch', async () => {
  const { page, hover, press } = await openControls()

  await hover(options)

  expect(await waitFor(page, shows('Options'))).toBe(true)

  await press(options)

  expect(await waitFor(page, `${options}.ariaExpanded === 'true' && ${shows('')}`)).toBe(true)

  await hover(next)

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await page.evaluate(
    `${held}.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }))`,
  )

  expect(await page.evaluate(shows(shortcut))).toBe(true)

  await hover(options)

  expect(await waitFor(page, shows(''))).toBe(true)

  expect(await page.evaluate(`${options}.ariaExpanded`)).toBe('true')
})

test('opens on a hover after the hint of the focused control was dismissed', async () => {
  const { page, hover } = await openControls()

  await page.press('Tab')

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, shows(''))).toBe(true)

  await hover(next)

  expect(await waitFor(page, shows(shortcut))).toBe(true)
})

test('names the control under a released drag', async () => {
  const { page, hover } = await openControls()

  const blank = { x: 180, y: 500, button: 'left', clickCount: 1 }

  await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...blank })

  await hover(next, { button: 'left', buttons: 1 })

  await page.cdp('Input.dispatchMouseEvent', {
    ...blank,
    type: 'mouseReleased',
    ...(await centre(page, next)),
  })

  expect(await waitFor(page, shows(shortcut))).toBe(true)
})

test('follows the text of the control it holds and stays closed once dismissed', async () => {
  const { page, hover } = await openControls()

  await hover(held)

  expect(await waitFor(page, shows('Run is open'))).toBe(true)

  await page.evaluate(`${held}.dataset.hint = 'Waiting for the connection'`)

  expect(await waitFor(page, shows('Waiting for the connection'))).toBe(true)

  await page.press('Tab')

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, shows(''))).toBe(true)

  await page.evaluate(`${next}.ariaLabel = 'Last in queue'`)

  await page.evaluate(
    'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))',
  )

  expect(await page.evaluate(shows(''))).toBe(true)
})

test.each(['200px', '0px'])('lets the pointer reach only a disabled hint, %s down', async (top) => {
  const { page, hover } = await openControls()

  await page.evaluate(`document.querySelector('main').style.paddingTop = '${top}'`)

  await hover(held)

  expect(await waitFor(page, shows('Run is open'))).toBe(true)

  await page.cdp('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    ...(await page.evaluate<Point>(`(() => {
      const control = ${held}.getBoundingClientRect()
      const shown = ${tooltip}.getBoundingClientRect()
      const [above, below] = shown.top < control.top ? [shown, control] : [control, shown]

      return { x: control.x + control.width / 2, y: (above.bottom + below.top) / 2 }
    })()`)),
  })

  await hover(tooltip)

  expect(await waitFor(page, `${tooltip}.matches(':hover') && ${shows('Run is open')}`)).toBe(true)

  await hover(next)

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await hover(tooltip)

  expect(await waitFor(page, shows(''))).toBe(true)
})

test('closes when the pointer leaves the document', async () => {
  const { page, hover } = await openControls()

  await hover(next)

  expect(await waitFor(page, shows(shortcut))).toBe(true)

  await page.evaluate(
    `${next}.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }))`,
  )

  expect(await waitFor(page, shows(''))).toBe(true)
})
