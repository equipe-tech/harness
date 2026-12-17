import { expect, test } from 'bun:test'

import { imageBase64 } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { waitFor } from './workspace/components/Conversation.window.test-utils.ts'

test('uploads a second heading drop while the first is pending and removes its thumbnail and chip', async () => {
  const {
    outputs: [bundle],
  } = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./App.drop.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  if (!bundle) {
    throw new Error('Missing thread drop fixture')
  }

  using server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === '/app.js'
        ? new Response(bundle, { headers: { 'content-type': 'text/javascript' } })
        : new Response('<!doctype html><meta charset=utf-8><body><script src="/app.js"></script>', {
            headers: { 'content-type': 'text/html' },
          }),
  })

  await using page = new Bun.WebView({ backend: 'chrome', width: 1200 })

  await page.navigate(server.url.href)

  expect(await waitFor(page, "document.querySelector('[data-image-drop] [role=textbox]')")).toBe(
    true,
  )

  await page.evaluate(`(() => {
    window.uploads = []
    document.addEventListener('upload', ({ detail }) => uploads.push(detail))
    window.drag = (type, name) => {
      const dataTransfer = new DataTransfer()
      const bytes = Uint8Array.from(atob('${imageBase64}'), c => c.charCodeAt(0))
      dataTransfer.items.add(new File([bytes], name, { type: 'image/png' }))
      document.querySelector('[data-image-drop] h1').dispatchEvent(
        new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })
      )
    }
    drag('dragenter', 'first.png')
  })()`)

  expect(await waitFor(page, "document.querySelector('.image-drop')")).toBe(true)

  await page.evaluate("drag('drop', 'first.png')")

  expect(await waitFor(page, "uploads.length && !document.querySelector('.image-drop')")).toBe(true)

  await page.evaluate("drag('drop', 'second.png')")

  expect(await waitFor(page, 'uploads.length === 2')).toBe(true)

  expect(await page.evaluate('uploads')).toEqual(['first.png', 'second.png'])

  const images = `Array.from(document.querySelectorAll('.composer-image img'), img => img.alt)`
  const chips = `Array.from(document.querySelectorAll('[role=textbox] [contenteditable=false]'), chip => chip.textContent)`

  expect(
    await waitFor(
      page,
      "document.querySelectorAll('.composer-image[aria-busy=true]').length === 2",
    ),
  ).toBe(true)

  expect(await page.evaluate(chips)).toEqual(['first.png', 'second.png'])

  await page.evaluate("document.dispatchEvent(new Event('finish-upload'))")

  expect(
    await waitFor(page, "document.querySelectorAll('.composer-image button').length === 2"),
  ).toBe(true)

  expect(await page.evaluate(images)).toEqual(['first.png', 'second.png'])

  expect(await page.evaluate(chips)).toEqual(['first.png', 'second.png'])

  await page.evaluate(`document.querySelector('[aria-label="Remove second.png"]').click()`)

  expect(await waitFor(page, `${images}.length === 1`)).toBe(true)

  expect(await page.evaluate(images)).toEqual(['first.png'])

  expect(await page.evaluate(chips)).toEqual(['first.png'])
})
