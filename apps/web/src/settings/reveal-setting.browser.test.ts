import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./reveal-setting.fixture.ts'), {
  extraCss: 'main { height: 300px; overflow: auto } .filler { height: 2000px }',
})

const load = "document.dispatchEvent(new Event('load-setting'))"

const watching = "document.body.dataset.watching === 'true'"

const loaded = "document.querySelector('#late-setting') !== null"

const scrolled = "document.querySelector('main').scrollTop"

test('waits for a setting that loads late, then scrolls to it and focuses its control', async () => {
  const page = await openPage({ width: 600, height: 400 })

  expect(await waitFor(page, watching, 30_000)).toBe(true)

  await page.evaluate(load)

  expect(await waitFor(page, "document.activeElement.textContent === 'Change'")).toBe(true)

  expect(await page.evaluate<number>(scrolled)).toBeGreaterThan(1500)

  expect(await page.evaluate("document.querySelector('[data-found]') !== null")).toBe(true)
})

test('leaves the page alone when the user acts before the setting loads', async () => {
  const page = await openPage({ width: 600, height: 400 })

  expect(await waitFor(page, watching, 30_000)).toBe(true)

  await page.evaluate("document.body.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))")

  await page.evaluate(load)

  expect(await waitFor(page, loaded)).toBe(true)

  expect(await waitFor(page, "document.querySelector('[data-found]') !== null", 300)).toBe(false)

  expect(await page.evaluate<number>(scrolled)).toBe(0)
})
