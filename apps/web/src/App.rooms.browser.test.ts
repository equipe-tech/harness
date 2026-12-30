import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

const open = serveBrowserFixture(import.meta.resolve('./App.rooms.browser.fixture.ts'), {
  stylesheets: [
    'tokens',
    'styles',
    'group-looks',
    'inbox',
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

const mouseClick = async (page: Bun.WebView, selector: string) => {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const {left, top, width, height} = ${element(selector)}.getBoundingClientRect()
    return {x: left + width / 2, y: top + height / 2}
  })()`)

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
}

const mounted = async (width: number, body = '<body>', height = 800) => {
  const page = await open({
    width,
    height,
    body,
    head: '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">',
  })

  await page.cdp('Emulation.setDeviceMetricsOverride', {
    width,
    height,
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

test('a short room keeps question actions visible while tabbing through the options', async () => {
  const { page, click, until } = await mounted(360, '<body>', 660)

  await click('[aria-label="Open room"]')

  await until(`!!${element('.room-status .question-actions')}`)

  const visible = () =>
    page.evaluate(`(() => {
    const status = document.querySelector('.room-status').getBoundingClientRect()
    const actions = document.querySelector('.room-status .question-actions').getBoundingClientRect()
    const log = document.querySelector('.room-log').getBoundingClientRect()
    const option = document.activeElement.closest('.question-option')?.getBoundingClientRect()
    return actions.top >= status.top && actions.bottom <= status.bottom && log.height >= 160 &&
      (!option || (option.top >= status.top && option.bottom <= actions.top))
  })()`)

  expect(await visible()).toBe(true)

  await page.evaluate(`${element('.room-needs .worker-row')}.focus()`)

  for (const selector of [
    'button.question-option',
    'button.question-option:nth-child(2)',
    '.question-other input',
  ]) {
    await page.press('Tab')

    await until(focused(`.room-status ${selector}`))

    expect(await visible()).toBe(true)
  }
})

const failedAction = (label: 'Edit' | 'Discard') =>
  `[...document.querySelectorAll('.room-sent button')].find(button => button.textContent === '${label}')`

const failedPost = async (width: number) => {
  const opened = await mounted(width)

  const { page, click, until } = opened

  await click('[aria-label="Open room"]')

  await until(`!!${element(post)}`)

  await page.evaluate(`${element(post)}.focus()`)

  await page.cdp('Input.insertText', { text: 'First' })

  await page.press('Enter')

  await until(`!!${failedAction('Discard')}`)

  const resolve = async (label: 'Edit' | 'Discard') => {
    await page.evaluate(`${failedAction(label)}.focus()`)

    await page.press('Enter')

    await until(`!${element('.room-sent')}`)
  }

  return { ...opened, resolve }
}

test('editing a failed post returns the caret to the end of the combined draft', async () => {
  const { page, until, resolve } = await failedPost(360)

  await page.cdp('Input.insertText', { text: 'Next' })

  await page.press('ArrowLeft')

  await until('getSelection().focusOffset === 3')

  await resolve('Edit')

  await until(focused(post))

  await page.cdp('Input.insertText', { text: '!' })

  expect(await page.evaluate(`${element(post)}.textContent`)).toBe('First\nNext!')
})

test('discarding a failed post returns focus to the room editor', async () => {
  const { until, resolve } = await failedPost(1440)

  await resolve('Discard')

  await until(focused(post))
})

test('resolving a failed post without focus on the button leaves the current control alone', async () => {
  const { page, until } = await failedPost(1440)

  const close = '[aria-label="Close the room panel"]'

  await page.evaluate(`${failedAction('Edit')}.focus()`)

  await page.evaluate(`${element(close)}.focus()`)

  await page.evaluate(`${failedAction('Edit')}.click()`)

  await until(`${element(post)}.textContent === 'First'`)

  expect(await page.evaluate(focused(close))).toBe(true)
})

test('discarding a failed post with collaboration off returns focus to the room heading', async () => {
  const { page, until, resolve } = await failedPost(1440)

  await page.evaluate("document.dispatchEvent(new Event('stop-collaboration'))")

  await until(`${failedAction('Edit')}.disabled`)

  await resolve('Discard')

  await until(focused(heading))
})

test('failed post actions wrap together within the room', async () => {
  const { page } = await failedPost(1440)

  expect(
    await page.evaluate(`(() => {
    const row = document.querySelector('.room-sent')
    const actions = [...row.querySelectorAll('button')].map(button => button.getBoundingClientRect())
    return actions.every(action => action.top === actions[0].top && action.right <= row.getBoundingClientRect().right)
  })()`),
  ).toBe(true)
})

const options = '[aria-label="Room options for Checkout"]'

const confirming = async () => {
  const { page, click, until } = await mounted(1440)

  await click(opener)

  await click(options)

  await until(`!!${element('[role="menuitem"]')}`)

  await page.press('ArrowDown')

  await page.press('Enter')

  await until(`document.activeElement.textContent === 'Cancel'`)

  return { page, until }
}

test.each(['Escape', 'Enter'])(
  '%s on Cancel returns focus to room options and keeps the live log',
  async (key) => {
    const { page, until } = await confirming()

    await page.press(key)

    await until(`!${element('[role="alertdialog"]')}`)

    expect(
      await page.evaluate(
        `[${focused(options)}, getComputedStyle(document.activeElement).outlineStyle]`,
      ),
    ).toEqual([true, 'solid'])

    expect(await page.evaluate(`!!${element('.room-scroll')}`)).toBe(true)
  },
)

test('cancel returns to the heading when room options became unavailable', async () => {
  const { page, until } = await confirming()

  await page.evaluate("document.dispatchEvent(new Event('reconnecting'))")

  await until(`${element(options)}.disabled`)

  await page.press('Escape')

  await until(`!${element('[role="alertdialog"]')}`)

  expect(await page.evaluate(focused(heading))).toBe(true)
})

const jump = '.room-log .jump-latest-button'
const log = '.room-scroll'

const reading = async () => {
  const { page, click, until } = await mounted(1440)

  await click(opener)

  await until(`!!${element('.room-log [aria-posinset="50"]')}`)

  await page.evaluate(`${element(log)}.scrollTop = 0`)

  await until(`!!${element(jump)}`)

  return { page, until }
}

test('jumping to latest from the keyboard returns focus to the log', async () => {
  const { page, until } = await reading()

  await page.evaluate(`${element(jump)}.focus()`)

  await page.press('Enter')

  await until(`!${element(jump)}`)

  expect(await page.evaluate(focused(log))).toBe(true)
})

test('clicking jump to latest keeps the room editor focused', async () => {
  const { page, until } = await reading()

  await page.evaluate(`${element(post)}.focus()`)

  await mouseClick(page, jump)

  await until(`!${element(jump)}`)

  expect(await page.evaluate(focused(post))).toBe(true)
})

test('F6 alternates between a question in the thread and the room editor', async () => {
  const { page, click, until } = await mounted(1440)

  const question = '.sheet .composer-area[aria-label="Question"]'

  const switchChat = async () => {
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F6' })

    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F6' })
  }

  await click(opener)

  await click('.room-log [aria-posinset="49"] a')

  await until(`!!${element(question)}`)

  await page.evaluate(`${element(post)}.focus()`)

  await switchChat()

  await until(focused(question))

  await switchChat()

  await until(focused(post))
})

const listed = `[...document.querySelectorAll('.room-members .worker-row, .room-members .worker-more')]
  .map(button => button.ariaLabel ?? button.textContent)`

test('four done members stay listed alongside failures and idle members without a toggle', async () => {
  const { page, click } = await mounted(1440, '<body data-members="9" data-mixed>')

  await click(opener)

  await click('.room-members h3 button')

  expect(await page.evaluate(listed)).toEqual([
    'Search, Running',
    'Check 3, Done',
    'Check 4, Done',
    'Check 5, Done',
    'Check 6, Done',
    'Check 1, Failed',
    'Check 0, Idle',
    'Check 2, Idle',
  ])
})

test('the done toggle precedes failed and idle members and keeps a focused member listed', async () => {
  const { page, click, until } = await mounted(1440, '<body data-members="10" data-mixed>')

  const toggle = '.room-members .worker-more'
  const last = '.room-members [aria-label="Check 7, Done"]'

  await click(opener)

  await click('.room-members h3 button')

  expect(await page.evaluate(listed)).toEqual([
    'Search, Running',
    'Check 3, Done',
    'Check 4, Done',
    'Check 5, Done',
    'Show 2 more',
    'Check 1, Failed',
    'Check 0, Idle',
    'Check 2, Idle',
  ])

  await click(toggle)

  await until(`${element(toggle)}.ariaExpanded === 'true' && !!${element(last)}`)

  await page.evaluate(`${element(last)}.focus()`)

  await click(toggle)

  await until(`${element(toggle)}.ariaExpanded === 'false' && ${focused(last)}`)

  await page.evaluate(`${element(toggle)}.focus()`)

  await until(`!${element(last)} && ${focused(toggle)}`)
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
    await mouseClick(page, selector)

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
