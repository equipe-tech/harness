import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./wallpaper-change.fixture.ts'))

const pick = (page: Bun.WebView, name: string, fill: string) =>
  page.evaluate(`(async () => {
  const canvas = new OffscreenCanvas(2, 2)
  const context = canvas.getContext('2d')
  context.fillStyle = '${fill}'
  context.fillRect(0, 0, 2, 2)
  const transfer = new DataTransfer()
  transfer.items.add(new File([await canvas.convertToBlob()], '${name}', { type: 'image/png' }))
  const input = document.querySelector('input[type=file]')
  input.files = transfer.files
  input.dispatchEvent(new Event('change', { bubbles: true }))
})()`)

const release = async (page: Bun.WebView) => {
  await page.evaluate("document.dispatchEvent(new Event('release'))")

  expect(await waitFor(page, '!!document.body.dataset.readback')).toBe(true)

  return page.evaluate('JSON.parse(document.body.dataset.readback)')
}

test('the last picked wallpaper replaces an in-flight save on screen and after reload', async () => {
  const page = await openPage()

  await pick(page, 'first.png', '#ff0000')

  expect(await waitFor(page, "document.body.dataset.paused === 'true'")).toBe(true)

  await pick(page, 'second.png', '#00ff00')

  const filename = "document.querySelector('.background-actions label').textContent"

  expect(await waitFor(page, `${filename} === 'second.png'`)).toBe(true)

  expect(await release(page)).toEqual({ restored: 'second.png', matches: true })

  expect(await page.evaluate(filename)).toBe('second.png')

  expect(
    await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="Change background"]')
    return document.getElementById(input.getAttribute('aria-describedby'))?.textContent
  })()`),
  ).toBe('second.png')
})

test('a refused wallpaper write reports failure and leaves the wallpaper unchanged', async () => {
  const page = await openPage({ body: '<body data-full>' })

  await pick(page, 'failed.png', '#ffffff')

  expect(await waitFor(page, "!!document.querySelector('.settings-row-error[role=alert]')")).toBe(
    true,
  )

  expect(await release(page)).toEqual({ restored: null, matches: null })
})
