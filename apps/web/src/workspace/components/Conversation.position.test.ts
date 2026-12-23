import { beforeAll, expect, test } from 'bun:test'

import { conversationFixture, waitFor } from './Conversation.window.test-utils.ts'

let fixture: string

beforeAll(async () => {
  fixture = await conversationFixture()
})

const openConversation = async (page: Bun.WebView, attributes = '') => {
  await page.navigate(
    `data:text/html,<title>Reading</title><body data-tall data-reading data-completed ${attributes}>`,
  )

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.view = () => document.querySelector('.timeline')
    window.atEnd = () => view().scrollHeight - view().scrollTop - view().clientHeight < 1
    window.reply = () => view().querySelector('[data-turn="43"] .message-assistant')
    window.offset = () => reply().getBoundingClientRect().top - view().getBoundingClientRect().top
    window.click = id => document.getElementById(id).click()
  })()`)
}

test('opens a long reply at its end and follows the updated end on return', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await openConversation(page)

  expect(await waitFor(page, 'view().scrollTop > 0 && atEnd()')).toBe(true)

  await page.evaluate('click("switch")')

  expect(await waitFor(page, 'document.querySelector("#back") && atEnd()')).toBe(true)

  await page.evaluate('click("back")')

  expect(await waitFor(page, 'document.querySelector("#switch") && atEnd()')).toBe(true)

  await page.evaluate('click("prompt")')

  expect(
    await waitFor(
      page,
      `view().textContent.includes("Next task") && atEnd() &&
       view().querySelector('.turn-latest .user-message').getBoundingClientRect().bottom <
       view().getBoundingClientRect().top`,
    ),
  ).toBe(true)
})

test('restores the visible part of an offscreen reply after another thread and a new turn', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await openConversation(page)

  expect(await waitFor(page, 'view().scrollTop > 0 && !reply()')).toBe(true)

  await page.cdp('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  })

  await page.click('[aria-label="Task 21"]')

  expect(
    await waitFor(
      page,
      `reply() && view().querySelector('[data-turn="41"]') && offset() > 0 && offset() < 250`,
    ),
  ).toBe(true)

  await page.evaluate(`new Promise(resolve => {
    view().addEventListener('scroll', () => resolve(true), { once: true })
    view().scrollTop += offset() + 93
  })`)

  expect(await waitFor(page, 'Math.abs(offset() + 93) < 1')).toBe(true)

  await page.evaluate('click("switch")')

  expect(await waitFor(page, 'document.querySelector("#back") && !reply()')).toBe(true)

  await page.evaluate('click("back")')

  expect(
    await waitFor(
      page,
      'reply() && Math.abs(offset() + 93) < 1 && !document.querySelector(".jump-latest").inert',
    ),
  ).toBe(true)

  await page.evaluate(`new Promise(resolve => {
    view().addEventListener('scroll', () => resolve(true), { once: true })
    view().scrollTop += 60
  })`)

  await page.evaluate('click("prompt")')

  expect(
    await waitFor(
      page,
      'view().textContent.includes("Next task") && reply() && Math.abs(offset() + 153) < 1',
    ),
  ).toBe(true)

  await page.evaluate('document.querySelector(".jump-latest-button").click()')

  expect(await waitFor(page, 'atEnd() && document.querySelector(".jump-latest").inert')).toBe(true)
})

test('aligns a local prompt when its matching echo replaces pending input above a long reply', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await openConversation(page, 'data-echo')

  expect(await waitFor(page, 'view().querySelector(".message-pending") && atEnd()')).toBe(true)

  await page.evaluate('click("prompt")')

  expect(
    await waitFor(
      page,
      `(() => {
      const turn = view().querySelector('.turn-latest')
      return !view().querySelector('.message-pending') && turn.textContent.includes('Next task') &&
        turn.clientHeight > view().clientHeight && Math.abs(
          turn.getBoundingClientRect().top - view().getBoundingClientRect().top -
          parseFloat(getComputedStyle(turn).scrollMarginBlockStart)
        ) < 1
    })()`,
    ),
  ).toBe(true)
})

const restoreLatestPage = async (attributes: string) => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await openConversation(page, attributes)

  await page.evaluate(`(() => {
    window.latest = () => view().querySelector('[data-history-window="Latest"]')
    window.target = () => latest().querySelector('[data-entry="850"]')
    window.position = () => target().getBoundingClientRect().top - view().getBoundingClientRect().top
  })()`)

  expect(await waitFor(page, 'latest() && atEnd() && !target()')).toBe(true)

  await page.evaluate(`view().scrollTop += latest().getBoundingClientRect().top -
    view().getBoundingClientRect().top + latest().clientHeight / 2`)

  expect(await waitFor(page, 'target()')).toBe(true)

  await page.evaluate(`new Promise(resolve => {
    view().addEventListener('scroll', () => resolve(true), { once: true })
    view().scrollTop += position() + 12
  })`)

  expect(await waitFor(page, 'target() && Math.abs(position() + 12) < 1')).toBe(true)

  await page.evaluate('click("switch")')

  expect(await waitFor(page, 'document.querySelector("#back") && latest() && !target()')).toBe(true)

  await page.evaluate('click("back")')

  expect(await waitFor(page, 'target() && Math.abs(position() + 12) < 1')).toBe(true)
}

test('restores a page outside the initial window of the latest turn', () =>
  restoreLatestPage('data-paged'))

test('restores an unmounted reply on a different page after switching to Zen', () =>
  restoreLatestPage('data-paged data-return-zen'))

test('opens at the end or saved offset when a conversation mounted behind Settings becomes visible', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await openConversation(page, 'style="display:none"')

  expect(await waitFor(page, 'view() && view().clientHeight === 0')).toBe(true)

  await page.evaluate('document.body.style.display = ""')

  expect(await waitFor(page, 'view().scrollTop > 0 && atEnd()')).toBe(true)

  await page.evaluate(`new Promise(resolve => {
    window.answer = () => view().querySelector('.turn-latest .message-assistant')
    window.answerTop = () => answer().getBoundingClientRect().top - view().getBoundingClientRect().top
    view().addEventListener('scroll', () => resolve(true), { once: true })
    view().scrollTop += answerTop() + 80
  })`)

  expect(await waitFor(page, 'Math.abs(answerTop() + 80) < 1')).toBe(true)

  await page.evaluate('click("switch")')

  expect(await waitFor(page, 'document.querySelector("#back") && atEnd()')).toBe(true)

  await page.evaluate('(() => { document.body.style.display = "none"; click("back") })()')

  expect(await waitFor(page, 'document.querySelector("#switch") && !view().clientHeight')).toBe(
    true,
  )

  await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.body.style.display = ''
      resolve(true)
    })
  }))`)

  expect(await waitFor(page, 'Math.abs(answerTop() + 80) < 1')).toBe(true)
})

test('remembers where the worker was left after a reply grows without scrolling', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await openConversation(page, 'data-worker')

  expect(await waitFor(page, 'view().scrollTop > 0 && atEnd()')).toBe(true)

  await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    window.before = view().scrollTop
    const content = view().querySelector('.timeline-content')
    const height = content.clientHeight
    const observer = new ResizeObserver(() => {
      if (content.clientHeight <= height) return
      observer.disconnect()
      resolve(true)
    })
    observer.observe(content)
    click('append')
  }))`)

  expect(await page.evaluate('view().scrollTop === before && !atEnd()')).toBe(true)

  await page.evaluate('click("switch")')

  expect(await waitFor(page, 'document.querySelector("#back")')).toBe(true)

  await page.evaluate('click("back")')

  expect(
    await waitFor(
      page,
      `view().querySelector('[data-entry="603"]') && Math.abs(view().scrollTop - before) < 1`,
    ),
  ).toBe(true)
})

test('keeps an inline turn jump when the first live snapshot arrives before its first scroll', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await openConversation(page, 'data-inline')

  await page.cdp('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  })

  expect(await waitFor(page, 'view().scrollTop > 0 && atEnd()')).toBe(true)

  await page.evaluate('click("switch")')

  expect(await waitFor(page, 'document.querySelector("#back")')).toBe(true)

  await page.evaluate('click("back")')

  expect(await waitFor(page, 'document.querySelector("#switch") && atEnd()')).toBe(true)

  const beforeScroll = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => {
    const start = view().scrollTop
    view().addEventListener('harness:release-follow', () => queueMicrotask(() => {
      click('prompt')
      resolve(view().scrollTop === start)
    }), { once: true })
    document.querySelector('[aria-label="Task 1"]').click()
  }))`)

  expect(beforeScroll).toBe(true)

  expect(
    await waitFor(
      page,
      `(() => {
      const turn = view().querySelector('[data-turn="3"]')
      return view().textContent.includes('Next task') && Math.abs(
        turn.getBoundingClientRect().top - view().getBoundingClientRect().top -
        parseFloat(getComputedStyle(turn).scrollMarginBlockStart)
      ) < 1
    })()`,
    ),
  ).toBe(true)
})

test('remembers the newly visible reply after one scroll into an unmounted range', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await openConversation(page, 'data-paged data-return-zen')

  expect(await waitFor(page, 'view().scrollTop > 0 && atEnd()')).toBe(true)

  await page.evaluate(`(() => {
    const list = view().querySelector('[data-history-window="Latest"]')
    const line = () => view().getBoundingClientRect().top
    const visible = () => [...list.querySelectorAll('[data-entry]')].find(node => {
      const box = node.getBoundingClientRect()
      return box.bottom > line() && box.top < line() + view().clientHeight
    })
    view().addEventListener('harness:rendered-turns', () => {
      const row = visible()
      if (window.restored || !row || !row.matches('.message-assistant')) return
      const entry = row.dataset.entry
      const offset = row.getBoundingClientRect().top - line()
      window.restored = () => {
        const target = view().querySelector('[data-entry="' + entry + '"]')
        return target && Math.abs(target.getBoundingClientRect().top - line() - offset) < 1
      }
      click('switch')
    })
    view().scrollTop += list.getBoundingClientRect().top - line() + list.clientHeight / 2
    window.inGap = !visible()
  })()`)

  expect(await page.evaluate('inGap')).toBe(true)

  expect(await waitFor(page, 'document.querySelector("#back")')).toBe(true)

  await page.evaluate('click("back")')

  expect(await waitFor(page, 'document.querySelector("#switch") && restored()')).toBe(true)
})
