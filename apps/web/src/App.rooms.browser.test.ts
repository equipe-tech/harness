import { expect, test } from 'bun:test'

import {
  confirming,
  element,
  failedAction,
  failedPost,
  focused,
  heading,
  mounted,
  mouseClick,
  opener,
  options,
  post,
  question,
  reply,
} from './App.room-page.fixture.ts'

test('returns focus from the room heading to the group that opened it', async () => {
  const { click, until } = await mounted(1440, '<body data-outside>')

  await click(opener)

  await until(focused(heading))

  await click('[aria-label="Close the room panel"]')

  await until(focused(opener))
})

test('the reader and editor survive navigation between group members', async () => {
  const { page, click, until } = await mounted(1440, '<body data-members="4">')

  await click(opener)

  await until(`!!${element('.room-log [aria-posinset="50"]')}`)

  await page.evaluate(`(window.editor = ${element(post)}).focus()`)

  await page.cdp('Input.insertText', { text: 'Keep this' })

  await page.evaluate(`new Promise(resolve => {
    const reader = ${element(log)}
    const hit = ({ x, y, width }) => document.elementFromPoint(x + width / 2, y + 1)?.closest('.room-post')
    window.reading = (row = hit(reader.getBoundingClientRect())) => row && [reader.scrollTop, row.ariaPosInSet]
    window.state = () => [reader === ${element(log)}, reading(), editor === ${element(post)}, editor.textContent]
    reader.addEventListener('scrollend', () => resolve(), { once: true })
    reader.scrollTop = 400
  })`)

  await until(`!!${element(jump)} && !!window.reading()`)

  const before = await page.evaluate('window.reading()')

  await click('.room-members [aria-label^="Check 0,"]')

  await until(`${element('.sheet h1')}?.textContent === 'Check 0' && !!${element('.room-tab')}`)

  expect(await page.evaluate('window.state()')).toEqual([true, before, true, 'Keep this'])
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

test.each([
  ['Changed', 51],
  ['Unavailable', 50],
  ['Remove', 51],
])(
  '%s keeps the room confirmation focused and lets Enter retry only after refusal',
  async (failure, next) => {
    const { page, until, opacity } = await confirming(failure)

    const dialog = '[role="alertdialog"]'
    const confirm = `${dialog} [aria-busy]`

    await page.press('Tab')

    await until(focused(confirm))

    await page.evaluate(`(() => {
      window.confirmations = []
      document.addEventListener('confirmed', event => window.confirmations.push(event.detail))
      document.activeElement.addEventListener('blur', () => { window.blurred = true }, { once: true })
    })()`)

    await page.press('Enter')

    await until(`${element(confirm)}?.ariaBusy === 'true'`)

    expect(await page.evaluate(`${focused(confirm)} && !window.blurred`)).toBe(true)

    expect(await opacity(confirm)).toBe(await opacity(`${dialog} .button:disabled`))

    await page.press('Enter')

    await mouseClick(page, confirm)

    await page.evaluate("document.dispatchEvent(new Event('refuse'))")

    await until(
      `!!${element(dialog + ' [role="alert"]')} && ${element(dialog + ' [aria-live="polite"]')}?.textContent.includes('${next} posts')`,
    )

    expect(await page.evaluate(`${focused(confirm)} && !window.blurred`)).toBe(true)

    await page.press('Enter')

    await until(`!${element(dialog)}`)

    expect(await page.evaluate('window.confirmations')).toEqual([50, next])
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

test.each([
  { body: '<body>', target: reply },
  { body: '<body data-waiting>', target: question },
])('closing a room opened from the narrow sidebar focuses $target', async ({ body, target }) => {
  const { click, until } = await mounted(360, body)

  await click('[aria-label="Toggle workspace sidebar"]')

  await until(`${element(opener)}.getBoundingClientRect().left >= 0`)

  await click(opener)

  await until(focused(heading))

  await click('[aria-label="Close the room panel"]')

  await until(focused(target))

  await click('[aria-label="Open room"]')

  await until(focused(heading))

  await click('[aria-label="Close the room panel"]')

  await until(focused('[aria-label="Open room"]'))
})
