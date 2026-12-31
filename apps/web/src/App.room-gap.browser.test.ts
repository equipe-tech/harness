import { expect, test } from 'bun:test'

import { element, mounted, opener } from './App.room-page.fixture.ts'

const log = element('.room-scroll')
const jump = element('.room-log .jump-latest-button')
const row = (post: number) => element(`.room-post[aria-posinset="${post}"]`)

type Reading = {
  post: number
  text: number
  offset: number
  bottom: number
  unread: string
  filled: boolean
}

const reading = async (middle = true) => {
  const { page, click, until } = await mounted(1440, '<body data-posts="100">', 960)

  await click(opener)

  await until(`!!${row(100)}`)

  await page.evaluate(`(() => {
    window.filled = () => {
      const { x, y, width, height } = ${log}.getBoundingClientRect()
      return [0.05, 0.5, 0.95].every(fraction =>
        document.elementFromPoint(x + width / 12, y + height * fraction)?.closest('.room-post'))
    }
    window.reading = (target) => {
      const view = ${log}
      const line = view.getBoundingClientRect().top
      const rows = [...view.querySelectorAll('.room-post')]
      const row = rows.find(item => target
        ? Number(item.ariaPosInSet) === target
        : item.getBoundingClientRect().bottom > line + 1)
      return {
        post: Number(row?.ariaPosInSet),
        offset: row?.getBoundingClientRect().top - line,
        text: row?.querySelector('.room-text').getBoundingClientRect().top - line,
        unread: ${jump}?.textContent ?? '',
        filled: filled(),
        bottom: view.scrollHeight - view.clientHeight - view.scrollTop,
      }
    }
    window.painted = (target) => new Promise(resolve => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve(reading(target)))))
  })()`)

  await until('reading().bottom <= 1 && filled()')

  if (middle) {
    await page.evaluate(`new Promise(resolve => {
      const view = ${log}
      view.addEventListener('scrollend', () => resolve(), { once: true })
      view.scrollTop = (view.scrollHeight - view.clientHeight) / 2
    })`)

    await until("reading().unread === 'Jump to latest' && filled()")

    await page.evaluate('painted()')
  }

  return { page, until }
}

test('dropping a prefix keeps the reader on the same post and counts new posts', async () => {
  const { page, until } = await reading()

  const before = await page.evaluate<Reading>('reading()')

  await page.evaluate("document.dispatchEvent(new Event('drop-prefix'))")

  await until(`!!${element('.room-post[aria-setsize="110"]')}`)

  const after = await page.evaluate<Reading>('painted()')

  expect(after).toMatchObject({ post: before.post, unread: '10 new posts', filled: true })
  expect(Math.abs(after.text - before.text)).toBeLessThanOrEqual(1)
})

test('a gap while reading shows the first surviving post and loads history above it', async () => {
  const { page, until } = await reading()

  await page.evaluate(`(() => {
    window.paints = []
    const sample = () => {
      if (${element('.room-post[aria-setsize="200"]')}) paints.push(filled())
      if (paints.length < 3) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    document.dispatchEvent(new Event('gap'))
  })()`)

  await until('paints.length === 3')

  const first = await page.evaluate<Reading>('reading()')

  expect(first).toMatchObject({ post: 151, offset: 0, unread: '100 new posts' })

  expect(await page.evaluate('paints')).toEqual([true, true, true])

  expect(await page.evaluate('document.body.dataset.before')).toBe('151')

  await page.evaluate("document.dispatchEvent(new Event('load-history'))")

  await until(`!!${row(150)} && !${element('.room-older.room-loading')}`)

  const loaded = await page.evaluate<Reading>('painted(151)')

  expect(Math.abs(loaded.text - first.text)).toBeLessThanOrEqual(1)
  expect(loaded).toMatchObject({ unread: '100 new posts', filled: true })
})

test.each([
  { change: 'gap', start: 'end', newest: 200 },
  { change: 'replace', start: 'middle', newest: 100 },
])(
  '$change from the $start follows the latest post without a count',
  async ({ change, start, newest }) => {
    const { page, until } = await reading(start === 'middle')

    await page.evaluate(`document.dispatchEvent(new Event('${change}'))`)

    await until(change === 'gap' ? `!!${row(newest)}` : `${log}.textContent.includes('Fresh')`)

    const after = await page.evaluate<Reading>(`painted(${newest})`)

    expect(after).toMatchObject({ post: newest, unread: '', filled: true })
    expect(Math.abs(after.bottom)).toBeLessThanOrEqual(1)

    const texts = `[...${log}.querySelectorAll('.room-text')]`

    expect(
      await page.evaluate(
        `${texts}.every(row => row.textContent.startsWith('Fresh') === ${change === 'replace'})`,
      ),
    ).toBe(true)
  },
)
