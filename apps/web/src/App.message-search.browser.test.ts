import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const openPage = serveBrowserFixture(
  import.meta.resolve('./App.message-search.browser.fixture.ts'),
  { stylesheets: ['tokens', 'styles', 'palette'] },
)

const field = "document.querySelector('.palette-input')"

const marked = (word: string) => `(() => {
  const [range] = [...(CSS.highlights.get('message-match') ?? [])]
  const box = range?.getBoundingClientRect()
  const view = document.querySelector('.timeline')?.getBoundingClientRect()

  return view && range?.toString() === '${word}' && box.top >= view.top && box.bottom <= view.bottom
})()`

const openMatch = async (page: Bun.WebView, word: string) => {
  await page.evaluate(
    "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }))",
  )

  expect(await waitFor(page, `document.activeElement === ${field}`)).toBe(true)

  await page.cdp('Input.insertText', { text: word })

  expect(await waitFor(page, "document.querySelector('.palette-excerpt mark')")).toBe(true)

  await page.press('Enter')
}

test.each([
  ['a message far above the newest turn', 'osprey', 121],
  ['a message inside a collapsed run', 'falcon', 203],
  ['a word deep inside a long reply', 'heron', 303],
  ['a word in the folded part of a long prompt', 'ibis', 361],
])('opens another thread at %s', async (_name, word, sequence) => {
  const page = await openPage({ width: 1200, height: 640, body: '<body>' })

  expect(await waitFor(page, "document.querySelector('message-field')", 20_000)).toBe(true)

  await openMatch(page, word)

  expect(await waitFor(page, marked(word), 10_000)).toBe(true)

  expect(
    await page.evaluate(
      `[...CSS.highlights.get('message-match')][0].startContainer.parentElement.closest('[data-entry]').dataset.entry`,
    ),
  ).toBe(String(sequence))
})

test('moves to another match in the open thread and gives the scroll back to the reader', async () => {
  const page = await openPage({ width: 1200, height: 640, body: '<body>' })

  expect(await waitFor(page, "document.querySelector('message-field')", 20_000)).toBe(true)

  await openMatch(page, 'osprey')

  expect(await waitFor(page, marked('osprey'), 10_000)).toBe(true)

  await openMatch(page, 'heron')

  expect(await waitFor(page, marked('heron'), 10_000)).toBe(true)

  await page.evaluate(`(() => {
    const timeline = document.querySelector('.timeline')
    timeline.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }))
    timeline.scrollTop = 0
  })()`)

  expect(
    await page.evaluate(`new Promise((resolve) => {
      const timeline = document.querySelector('.timeline')
      let frames = 0
      const check = () => (frames++ > 20 ? resolve(timeline.scrollTop) : requestAnimationFrame(check))
      check()
    })`),
  ).toBe(0)
})
