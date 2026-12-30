import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const open = serveBrowserFixture(import.meta.resolve('./App.rooms.browser.fixture.ts'), {
  stylesheets: [
    'tokens',
    'styles',
    'group-looks',
    'lifecycle-actions',
    'lifecycle-views',
    'pull-request',
    'room-panel',
    'room-members',
    'room-composer',
    'room-log',
  ],
})

const opener = '[aria-label="Open room for Checkout"]'
const heading = 'aside[aria-label="Room"] h2'
const post = 'message-field[aria-label="Room post"]'
const reply = 'message-field[aria-label="Message draft"]'

const element = (selector: string) => `document.querySelector('${selector}')`
const focused = (selector: string) => `document.activeElement === ${element(selector)}`

const mounted = async (width: number, body = '<body>') => {
  const page = await open({
    width,
    height: 800,
    body,
    head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
  })

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  })

  const until = async (condition: string) =>
    expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

  const click = async (selector: string) => {
    await until(`!!${element(selector)}`)

    await page.evaluate(`${element(selector)}.click()`)
  }

  await until(`!!${element(reply)}`)

  return { page, until, click }
}

test('returns focus from the room heading to the group that opened it', async () => {
  const { click, until } = await mounted(1440, '<body data-outside>')

  await click(opener)

  await until(focused(heading))

  await click('[aria-label="Close the room panel"]')

  await until(focused(opener))
})

test('the reader and editor survive navigation between group members', async () => {
  const { page, click, until } = await mounted(1440, '<body data-members="4">')

  const scroll = element('.room-scroll')

  await click(opener)

  await until(`!!${element('.room-log [aria-posinset="50"]')}`)

  await page.evaluate(`${element(post)}.focus()`)

  await page.cdp('Input.insertText', { text: 'Keep this' })

  await page.evaluate(
    `(() => { window.reader = ${scroll}; window.editor = ${element(post)}; window.reader.scrollTop = 400 })()`,
  )

  await until(`!!${element('.jump-latest-button')}`)

  await click('.room-members [aria-label^="Check 0,"]')

  await until(`${element('.sheet h1')}?.textContent === 'Check 0' && !!${element('.room-tab')}`)

  expect(
    await page.evaluate(
      `[window.reader === ${scroll}, window.reader.scrollTop, window.editor === ${element(post)}, window.editor.textContent]`,
    ),
  ).toEqual([true, 400, true, 'Keep this'])
})

test('a 360px room keeps its open question, last post and composer in reach', async () => {
  const { page, click, until } = await mounted(360, '<body data-members="20">')

  expect(
    await page.evaluate(`(() => {
    const room = document.querySelector('.sheet-header [aria-label="Open room"]').getBoundingClientRect()
    const workers = document.querySelector('.sheet-header .toggle-workers').getBoundingClientRect()
    return room.top === workers.top && room.right <= workers.left && workers.right <= innerWidth
  })()`),
  ).toBe(true)

  await click('[aria-label="Open room"]')

  await until(`!!${element(post)}`)

  await page.evaluate("document.dispatchEvent(new Event('show-question'))")

  const card = '.room-needs .question-card'
  const last = '.room-log [aria-posinset="50"]'

  await until(`!!${element(card)} && !!${element(last)}`)

  await until(`(() => {
    const log = document.querySelector('.room-scroll')
    const end = ${element(last)}.getBoundingClientRect()
    const input = ${element(post)}.getBoundingClientRect()
    const question = ${element(card)}.getBoundingClientRect()
    return innerWidth === 360 && [
      document.documentElement.scrollWidth <= innerWidth,
      [...document.querySelectorAll('.worker-dock, .worker-panel, .worker-tab-list, .room-needs, .room-compose, .room-scroll')].every(node => node.scrollWidth <= node.clientWidth),
      question.top >= 0 && question.bottom <= log.getBoundingClientRect().top,
      end.bottom <= log.getBoundingClientRect().bottom + 1 && end.top >= log.getBoundingClientRect().top,
      input.top >= end.bottom && input.bottom <= innerHeight,
    ].every(Boolean)
  })()`)
})

test('Escape dismisses a deletion without losing focus or the live log', async () => {
  const { page, click, until } = await mounted(1440)

  await click(opener)

  await click('[aria-label="Room options for Checkout"]')

  await until(`!!${element('[role="menuitem"]')}`)

  await page.press('ArrowDown')

  await page.press('Enter')

  await until(`document.activeElement.textContent === 'Cancel'`)

  await page.press('Escape')

  await until(`!${element('[role="alertdialog"]')} && ${focused(heading)}`)

  expect(await page.evaluate(`!!${element('.room-scroll')}`)).toBe(true)
})

test('a reopened room only replaces focus on its turn-on button', async () => {
  const { page, click, until } = await mounted(1440)

  const close = '[aria-label="Close the room panel"]'
  const toggle = async () => page.evaluate("document.dispatchEvent(new Event('change-room'))")

  await click(opener)

  await until(focused(heading))

  await page.evaluate(`${element(post)}.focus()`)

  await page.cdp('Input.insertText', { text: 'Saved' })

  await until(`${element(post)}.textContent === 'Saved'`)

  await toggle()

  await until(`!${element(post)}`)

  await page.evaluate(`${element(close)}.focus()`)

  await toggle()

  await until(`!!${element(post)}`)

  const kept = await page.evaluate(focused(close))

  await toggle()

  await until(`!${element(post)}`)

  await page.evaluate(`${element('.room-message button')}.focus()`)

  await click('.room-message button')

  await until(focused(post))

  await page.cdp('Input.insertText', { text: '!' })

  expect([kept, await page.evaluate(`${element(post)}.textContent`)]).toEqual([true, 'Saved!'])
})

test('typing after a free click follows the last surface in both directions', async () => {
  const { page, click, until } = await mounted(1440)

  const typeFrom = async (selector: string, key: string) => {
    const point = await page.evaluate<{ x: number; y: number }>(`(() => {
      const {left, top, width, height} = ${element(selector)}.getBoundingClientRect()
      return {x: left + width / 2, y: top + height / 2}
    })()`)

    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    }

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key })

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key })
  }

  await click(opener)

  await until(`!!${element(post)}`)

  await typeFrom('.sheet-header .title-status', 'a')

  await until(`${element(reply)}.textContent === 'a'`)

  await typeFrom('.room-line', 'b')

  await until(`${element(post)}.textContent === 'b'`)

  expect(await page.evaluate(`${element(reply)}.textContent`)).toBe('a')
})

test('closing a room opened from the narrow sidebar focuses the thread editor instead', async () => {
  const { click, until } = await mounted(360)

  await click('[aria-label="Toggle workspace sidebar"]')

  await until(`${element(opener)}.getBoundingClientRect().left >= 0`)

  await click(opener)

  await until(focused(heading))

  await click('[aria-label="Close the room panel"]')

  await until(focused(reply))

  await click('[aria-label="Open room"]')

  await until(focused(heading))

  await click('[aria-label="Close the room panel"]')

  await until(focused('[aria-label="Open room"]'))
})
