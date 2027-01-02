import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const mount = serveBrowserFixture(import.meta.resolve('./App.read-aloud.browser.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'message-file', 'math', 'read-aloud'],
})

const painted = (name: string) =>
  `[...(CSS.highlights.get('read-aloud-${name}') ?? [])].map(String).join('|')`

const word = (spoken: string) =>
  `document.dispatchEvent(new CustomEvent('speech-word', { detail: ${JSON.stringify(spoken)} }))`

const reply = `document.querySelector('.message-assistant[data-entry="40"]')`

const speaking =
  "(document.dispatchEvent(new Event('speech-list')), document.querySelector('#app').dataset.speaking)"

const named = (name: string) =>
  `document.querySelector('.sheet .read-aloud-bar [aria-label="${name}"]')`

const opened = async () => {
  const page = await mount({ width: 1280, height: 713, reducedMotion: 'reduce' })

  expect(await waitFor(page, `${reply}?.querySelector('[aria-label="Read aloud"]') != null`)).toBe(
    true,
  )

  await page.evaluate(`${reply}.querySelector('[aria-label="Read aloud"]').click()`)

  expect(await waitFor(page, `${named('Stop reading')} !== null`)).toBe(true)

  expect(await waitFor(page, `${speaking} !== ''`)).toBe(true)

  return page
}

const marks = async (page: Bun.WebView, spoken: string, shown: string, block: string) => {
  await page.evaluate(word(spoken))

  await waitFor(page, `${painted('word')} === ${JSON.stringify(shown)}`)

  expect(await page.evaluate<string>(painted('word'))).toBe(shown)

  expect(await page.evaluate<string>(painted('block'))).toContain(block)
}

test('marks the spoken word and its block where the reply shows them', async () => {
  const page = await opened()

  await marks(page, 'half', 'half', 'Totals round half to even, so a total')

  await marks(page, 'round.ts', 'round.ts', 'The rule lives in')

  await marks(page, '3.5', '3.5', '3.5')

  await marks(page, 'old', 'old', 'Remove the old helper')

  await page.evaluate(word('e = 0'))

  expect(
    await waitFor(page, `document.querySelector('.math-formula[data-read-aloud="word"]') !== null`),
  ).toBe(true)

  await page.evaluate(`${named('Stop reading')}.click()`)

  expect(
    await waitFor(
      page,
      `!CSS.highlights.has('read-aloud-word') && document.querySelector('[data-read-aloud]') === null`,
    ),
  ).toBe(true)
})

test('reads from a word that the listener clicks', async () => {
  const page = await opened()

  await page.evaluate(word('Totals'))

  expect(await waitFor(page, `${painted('word')} === 'Totals'`)).toBe(true)

  const place = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = ${reply}.querySelector('strong').nextSibling
    const range = document.createRange()
    const start = node.data.indexOf('drifts')
    range.setStart(node, start)
    range.setEnd(node, start + 6)
    const { left, top, width, height } = range.getBoundingClientRect()
    return { x: left + width / 2, y: top + height / 2 }
  })()`)

  await page.click(place.x, place.y)

  expect(await waitFor(page, `${speaking}.startsWith('drifts up over many invoices.')`)).toBe(true)
})

test('keeps the spoken word clear of the composer', async () => {
  const page = await opened()

  await page.evaluate(word('Totals'))

  expect(await waitFor(page, `${painted('word')} === 'Totals'`)).toBe(true)

  await page.evaluate(`(() => {
    const timeline = document.querySelector('.timeline')
    const row = ${reply}.querySelector('tbody tr:last-child').getBoundingClientRect()
    const bar = document.querySelector('.sheet .read-aloud-bar').getBoundingClientRect()
    timeline.scrollBy({ top: row.top - bar.top, behavior: 'instant' })
  })()`)

  await page.evaluate(word('3.5'))

  expect(await waitFor(page, `${painted('word')} === '3.5'`)).toBe(true)

  expect(
    await waitFor(
      page,
      `(() => {
        const [range] = CSS.highlights.get('read-aloud-word')
        return range.getBoundingClientRect().bottom <= document.querySelector('.sheet .read-aloud-bar').getBoundingClientRect().top
      })()`,
    ),
  ).toBe(true)
})

test('keeps reading when its response leaves the rendered list, and brings the listener back', async () => {
  const page = await opened()

  await page.evaluate(word('half'))

  await page.evaluate(`(() => {
    const timeline = document.querySelector('.timeline')
    timeline.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    timeline.scrollTo({ top: 0, behavior: 'instant' })
  })()`)

  const back = `[...document.querySelectorAll('.read-aloud-bar button')].find((button) => button.textContent === 'Jump to current')`

  expect(await waitFor(page, `${back} !== undefined`)).toBe(true)

  await page.evaluate(word('drifts'))

  expect(await page.evaluate<number>("document.querySelector('.timeline').scrollTop")).toBe(0)

  await page.evaluate(`${back}.click()`)

  expect(await waitFor(page, `${painted('word')} === 'drifts' && ${back} === undefined`)).toBe(true)
})

test('keeps the keyboard in the conversation when the controls leave', async () => {
  const page = await opened()

  await page.evaluate(`${named('Stop reading')}.focus()`)

  await page.press('Enter')

  expect(
    await waitFor(
      page,
      "document.querySelector('.sheet .read-aloud-bar') === null || document.querySelector('.sheet .read-aloud-bar').hidden",
    ),
  ).toBe(true)

  expect(await page.evaluate<string>('document.activeElement.className')).toContain('timeline')
})
