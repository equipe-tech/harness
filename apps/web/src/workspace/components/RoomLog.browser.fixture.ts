import { expect } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./RoomLog.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'room-log'],
  extraCss: 'main { height: 100dvh; display: grid; grid-template-rows: minmax(0, 1fr) auto; }',
})

export const viewport = "document.querySelector('.room-scroll')"
export const row = (index: number) => `document.querySelector('li[aria-posinset="${index}"]')`
export const mounted = "document.querySelectorAll('li').length"
export const jump = "document.querySelector('.jump-latest-button')"
export const rect = (node: string) => `${node}?.getBoundingClientRect()`

export const endVisible = (index: number) =>
  `${rect(row(index))}?.bottom <= ${rect(viewport)}?.bottom + 1 &&
   ${rect(row(index))}?.bottom > ${rect(viewport)}?.top &&
   ${viewport}.scrollHeight - ${viewport}.scrollTop - ${viewport}.clientHeight <= 1`

export const opened = async (count: number, attributes = '') => {
  const page = await openPage({
    width: 360,
    height: 800,
    head: '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\'">',
    body: `<body data-count="${count}" ${attributes}>`,
  })

  expect(await waitFor(page, endVisible(count))).toBe(true)

  return page
}

export const frame = (page: Bun.WebView, change: string) =>
  page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const main = document.querySelector('main')
    const height = main.clientHeight
    const log = ${viewport}
    ${change}
    requestAnimationFrame(() => requestAnimationFrame(() => resolve({
      gap: log.scrollHeight - log.scrollTop - log.clientHeight,
      jump: !!${jump}
    })))
  }))`)

export const pendingPage = async () => {
  const page = await opened(145, 'data-paging data-consecutive')

  await frame(page, 'log.focus(); log.scrollTop = 160')

  expect(await waitFor(page, `!!${row(96)} && !!document.querySelector('#prepend')`)).toBe(true)

  const top = `${rect(`${row(96)}?.querySelector('.room-text')`)}?.top`

  const origin = await page.evaluate<number>(`${top} + ${viewport}.scrollTop`)

  const above = `${rect(row(95))}?.bottom <= ${top}`
  const anchored = `Math.abs(${top} - ${origin}) <= 1`

  return { page, above, anchored }
}

export const startKey = async (page: Bun.WebView, key: string) => {
  if (key === 'Home') {
    await page.press('Home')
  } else {
    for (const type of ['keyDown', 'keyUp']) {
      await page.cdp('Input.dispatchKeyEvent', { type, key: 'ArrowUp', modifiers: 4 })
    }
  }
}

export const held = async (motion: string) => {
  const page = await opened(50, 'data-tall')

  await page.evaluate(`(() => {
    window.released = new Promise(done => {
      document.addEventListener('released', event => done(event.detail), { once: true })
    })
    window.climbed = new Promise(done => document.addEventListener('climbed', () => done(true), { once: true }))
    document.dispatchEvent(new Event('${motion}'))
  })()`)

  return page
}

export const atEnd = (index: number) =>
  `${endVisible(index)} && ${viewport}.scrollHeight === ${viewport}.scrollTop + ${viewport}.clientHeight`

export const headings = async (width: number) => {
  const page = await opened(2, 'data-addressed')

  await frame(page, `main.style.width = '${width}px'`)

  return page.evaluate(`(() => {
    const range = document.createRange()
    range.selectNodeContents(${row(1)}.querySelector('strong'))
    const former = ${row(2)}.querySelector('.room-by')
    return {
      lines: range.getClientRects().length,
      fits: ${viewport}.scrollWidth <= ${viewport}.clientWidth,
      links: former.querySelectorAll('a').length,
      timeInView: former.querySelector('time').getBoundingClientRect().right <= former.getBoundingClientRect().right
    }
  })()`)
}

export const deliveryGaps = async () => {
  const page = await opened(6, 'data-deliveries data-consecutive')

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await frame(page, '')

  const gaps = await page.evaluate<
    Array<{ above: number; below: number }>
  >(`[1, 3, 4, 5].map(index => {
    const row = document.querySelector('li[aria-posinset="' + index + '"]')
    const text = row.querySelector('.room-text').getBoundingClientRect()
    const next = row.nextElementSibling.querySelector('.room-text').getBoundingClientRect()
    const line = row.querySelector('.room-sent')
    const status = (line.querySelector('span') ?? line).getBoundingClientRect()
    return { above: status.top - text.bottom, below: next.top - line.getBoundingClientRect().bottom }
  })`)

  return { page, gaps }
}
