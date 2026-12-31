import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'
import { pinch } from '../../pinch.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./FlowFigure.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'visuals', 'zoom-viewer'],
})

const inlinePlace = `(() => {
  const step = [...document.querySelectorAll('.inline-stage .flow-step')].at(-1)
  const { left, top, width, height } = step.getBoundingClientRect()
  return { x: left + width / 2, y: top + height / 2, width }
})()`

const step = "[...document.querySelectorAll('[role=dialog] .flow-step')].at(-1)"

const place = `(() => {
  const { left, top, width, height } = ${step}.getBoundingClientRect()
  return { x: left + width / 2, y: top + height / 2, width }
})()`

type Place = { readonly x: number; readonly y: number; readonly width: number }

test('keeps the step under the pointer while it grows', async () => {
  const page = await openPage({ width: 900, height: 700 })

  expect(await waitFor(page, "document.querySelector('.flow-figure') !== null")).toBe(true)

  await page.click('[aria-label="Expand flowchart"]')

  expect(await waitFor(page, `${step} !== undefined`)).toBe(true)

  expect(await waitFor(page, 'document.getAnimations().length === 0')).toBe(true)

  const before = await page.evaluate<Place>(place)

  for (let turn = 0; turn < 4; turn++) {
    await pinch(page, before.x, before.y, -40)
  }

  expect(
    await waitFor(page, "document.querySelector('.zoom-controls').textContent.includes('495%')"),
  ).toBe(true)

  const after = await page.evaluate<Place>(place)

  expect(after.width / before.width).toBeCloseTo(4.95, 1)

  expect(Math.abs(after.x - before.x)).toBeLessThan(4)

  expect(after.y).toBeGreaterThan(0)

  expect(after.y).toBeLessThan(700)

  expect(await page.evaluate('visualViewport.scale')).toBe(1)

  await page.click('[role=dialog] [aria-label="Reset zoom"]')

  expect(await waitFor(page, `Math.abs(${place}.width - ${before.width}) < 1`)).toBe(true)

  await page.evaluate(`(() => {
    const stage = document.querySelector('.zoom-stage')
    stage.dispatchEvent(new Event('gesturestart', { cancelable: true }))
    stage.dispatchEvent(Object.assign(new Event('gesturechange', { cancelable: true }), { scale: 1.5 }))
  })()`)

  expect(
    await waitFor(page, "document.querySelector('.zoom-controls').textContent.includes('150%')"),
  ).toBe(true)

  await page.press('Escape')

  expect(await waitFor(page, "document.querySelector('[role=dialog]') === null")).toBe(true)
})

const mouse = (page: Bun.WebView, type: string, x: number, y: number) =>
  page.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 })

test('zooms and moves a flowchart in place and returns it to its size', async () => {
  const page = await openPage({ width: 900, height: 700 })

  expect(await waitFor(page, "document.querySelector('.inline-stage') !== null")).toBe(true)

  const before = await page.evaluate<Place>(inlinePlace)

  const height = await page.evaluate<number>("document.querySelector('.flow-figure').offsetHeight")

  for (let turn = 0; turn < 3; turn++) {
    await pinch(page, before.x, before.y, -40)
  }

  expect(
    await waitFor(page, "document.querySelector('.zoom-pad').textContent === 'Zoom 332%'"),
  ).toBe(true)

  const zoomed = await page.evaluate<Place>(inlinePlace)

  expect(zoomed.width / before.width).toBeCloseTo(3.32, 1)

  expect(Math.abs(zoomed.x - before.x)).toBeLessThan(4)

  expect(await page.evaluate("document.querySelector('[role=dialog]')")).toBeNull()

  await mouse(page, 'mousePressed', 300, 100)

  await mouse(page, 'mouseMoved', 350, 100)

  await mouse(page, 'mouseMoved', 420, 100)

  await mouse(page, 'mouseReleased', 420, 100)

  expect(await waitFor(page, `Math.abs(${inlinePlace}.x - ${zoomed.x + 120}) < 2`)).toBe(true)

  await page.click('.zoom-pad [aria-label="Reset zoom"]')

  expect(await waitFor(page, `Math.abs(${inlinePlace}.width - ${before.width}) < 1`)).toBe(true)

  expect(await page.evaluate("document.querySelector('.flow-figure').offsetHeight")).toBe(height)
})

const control = (name: string) => `.zoom-pad [aria-label="${name}"]`

test('zooms, moves and resets a flowchart with its buttons', async () => {
  const page = await openPage({ width: 900, height: 700 })

  const stage = "document.querySelector('.inline-stage')"
  const disabled = (name: string) => `document.querySelector('${control(name)}').disabled`

  expect(await waitFor(page, `${stage} !== null`)).toBe(true)

  expect(await page.evaluate(disabled('Move right'))).toBe(true)

  expect(await page.evaluate(disabled('Zoom out'))).toBe(true)

  const top = `document.querySelector('${control('Zoom in')}').getBoundingClientRect().top`

  const place = await page.evaluate<number>(top)

  await page.click(control('Zoom in'))

  expect(
    await waitFor(page, "document.querySelector('.zoom-pad').textContent === 'Zoom 125%'"),
  ).toBe(true)

  for (let press = 0; press < 5; press++) {
    await page.click(control('Zoom in'))
  }

  expect(
    await waitFor(page, "document.querySelector('.zoom-pad').textContent === 'Zoom 600%'"),
  ).toBe(true)

  expect(await page.evaluate<number>(top)).toBe(place)

  for (const [name, side, sign] of [
    ['Move right', 'scrollLeft', 1],
    ['Move left', 'scrollLeft', -1],
    ['Move down', 'scrollTop', 1],
    ['Move up', 'scrollTop', -1],
  ] as const) {
    const from = await page.evaluate<number>(`${stage}.${side}`)

    await page.click(control(name))

    expect(await waitFor(page, `(${stage}.${side} - ${from}) * ${sign} > 20`)).toBe(true)
  }

  await page.click(control('Reset zoom'))

  expect(await waitFor(page, `!${stage}.hasAttribute('data-zoomed')`)).toBe(true)

  expect(await waitFor(page, disabled('Move right'))).toBe(true)
})

test('copies the paths of a flowchart as text', async () => {
  const page = await openPage({ width: 900, height: 700 })

  expect(await waitFor(page, "document.querySelector('.flow-actions') !== null")).toBe(true)

  await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text) => { window.copied = text } },
  })`)

  await page.click('[aria-label="Copy flowchart"]')

  expect(await waitFor(page, 'window.copied !== undefined')).toBe(true)

  expect(await page.evaluate('window.copied')).toBe(
    'Request -> First token -> Reply\nFirst token -> Drop -> Run failed',
  )
})

test('chooses the next preset from the exact zoom and never pans without a pressed button', async () => {
  const page = await openPage({ width: 900, height: 700 })

  const stage = "document.querySelector('.inline-stage')"
  const shown = "document.querySelector('.zoom-pad').textContent"

  expect(await waitFor(page, `${stage} !== null`)).toBe(true)

  await page.evaluate(
    `${stage}.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, cancelable: true, deltaY: -40.28 }))`,
  )

  expect(await waitFor(page, `${shown} === 'Zoom 150%'`)).toBe(true)

  const before = await page.evaluate<Place>(inlinePlace)

  await page.click(control('Zoom in'))

  expect(await waitFor(page, `${inlinePlace}.width > ${before.width}`)).toBe(true)

  expect(await page.evaluate(shown)).toBe('Zoom 150%')

  const place = await page.evaluate(`(() => {
    const stage = ${stage}
    const from = stage.scrollLeft
    const pointer = (type, clientX, buttons) =>
      stage.dispatchEvent(
        new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', button: 0, buttons, clientX }),
      )
    pointer('pointerdown', 300, 1)
    pointer('pointermove', 302, 1)
    pointer('pointermove', 200, 0)
    pointer('pointermove', 100, 0)
    return stage.scrollLeft - from
  })()`)

  expect(place).toBe(0)
})

test('forgets a press that left the drawing and was released outside', async () => {
  const page = await openPage({ width: 900, height: 700 })

  const stage = "document.querySelector('.inline-stage')"

  expect(await waitFor(page, `${stage} !== null`)).toBe(true)

  for (let press = 0; press < 4; press++) {
    await page.click(control('Zoom in'))
  }

  expect(await waitFor(page, `${stage}.scrollLeft > 0`)).toBe(true)

  const from = await page.evaluate<number>(`${stage}.scrollLeft`)

  await mouse(page, 'mousePressed', 300, 100)

  await mouse(page, 'mouseMoved', 300, 690)

  await mouse(page, 'mouseReleased', 300, 690)

  await mouse(page, 'mousePressed', 300, 690)

  await mouse(page, 'mouseMoved', 260, 100)

  await mouse(page, 'mouseMoved', 200, 100)

  expect(await page.evaluate(`${stage}.scrollLeft`)).toBe(from)

  await mouse(page, 'mouseReleased', 200, 100)
})
