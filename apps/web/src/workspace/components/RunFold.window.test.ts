import { beforeAll, expect, test } from 'bun:test'

import { conversationFixture, waitFor } from './Conversation.window.test-utils.ts'

let fixture: string

beforeAll(async () => {
  fixture = await conversationFixture()
})

const open = async (page: Bun.WebView, attributes: string) => {
  await page.navigate(
    `data:text/html,<body data-narrated data-summary data-count="2" ${attributes}>`,
  )

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    timeline.style.overflowAnchor = 'none'
    window.jump = document.querySelector('.jump-latest')
    window.latest = () => timeline.querySelector('.turn-latest')
    window.fold = () => latest().querySelector('.run-fold')
    window.answer = () => [...latest().querySelectorAll('.message-assistant')].at(-1)
    window.offset = (node) => node.getBoundingClientRect().top - timeline.getBoundingClientRect().top
    window.atEnd = () => timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 1
    window.frames = () => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  })()`)
}

test('keeps the clicked row in place when a followed run expands, and follows again once closed', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await open(page, 'data-completed data-tall data-answer="11"')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  expect(await waitFor(page, 'atEnd() && jump.inert')).toBe(true)

  await page.evaluate('frames().then(() => { window.before = offset(fold()) })')

  expect(await page.evaluate('before > 0 && offset(latest()) < 0')).toBe(true)

  await page.click('.turn-latest .run-fold')

  expect(await waitFor(page, 'fold().ariaExpanded === "true" && !jump.inert')).toBe(true)

  await page.evaluate('frames()')

  expect(await page.evaluate('Math.abs(offset(fold()) - before) < 1')).toBe(true)

  await page.click('.turn-latest .run-fold')

  expect(await waitFor(page, 'fold().ariaExpanded === "false" && atEnd() && jump.inert')).toBe(true)
})

test('keeps the clicked row in place when expanding moves the turn into a virtual list', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await open(page, 'data-completed data-intermediate="70"')

  expect(await waitFor(page, 'fold() && jump.inert')).toBe(true)

  await page.evaluate('window.before = offset(fold())')

  await page.click('.turn-latest .run-fold')

  expect(
    await waitFor(page, 'latest().querySelector("[data-history-window]") && !jump.inert'),
  ).toBe(true)

  await page.evaluate('frames()')

  expect(await page.evaluate('Math.abs(offset(fold()) - before) < 1')).toBe(true)

  expect(await page.evaluate('document.activeElement === fold()')).toBe(true)
})

test.each([1, 70])(
  'keeps a paused reader on the final answer when the run folds %i intermediate messages',
  async (intermediate) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

    await open(page, `data-tall data-answer="40" data-intermediate="${intermediate}"`)

    expect(await waitFor(page, 'atEnd() && jump.inert && offset(answer()) < -200')).toBe(true)

    await page.evaluate('frames().then(() => { timeline.scrollTop += offset(answer()) + 200 })')

    expect(await waitFor(page, '!jump.inert')).toBe(true)

    await page.evaluate('frames().then(() => { window.before = offset(answer()) })')

    await page.evaluate('document.querySelector("#finish").click()')

    expect(await waitFor(page, 'fold() && Math.abs(offset(answer()) - before) < 1')).toBe(true)

    await page.evaluate('frames()')

    expect(await page.evaluate('Math.abs(offset(answer()) - before) < 1 && !jump.inert')).toBe(true)
  },
)

test.each([1, 70])(
  'brings the fold to a reader whose place was among %i messages that folded',
  async (intermediate) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

    await open(page, `data-tall data-answer="40" data-intermediate="${intermediate}"`)

    await page.evaluate('timeline.scrollTop += offset(latest()) + 500')

    expect(await waitFor(page, '!jump.inert && answer()')).toBe(true)

    await page.evaluate('frames()')

    await page.evaluate('document.querySelector("#finish").click()')

    expect(await waitFor(page, 'fold() && Math.abs(offset(fold()) - 48) < 1')).toBe(true)
  },
)

test.each([1, 70])(
  'stays at the end of the answer when the followed run folds %i intermediate messages',
  async (intermediate) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

    await open(
      page,
      `data-tall data-answer="40" data-trailing="3" data-intermediate="${intermediate}"`,
    )

    await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

    expect(await waitFor(page, 'atEnd() && jump.inert')).toBe(true)

    await page.evaluate('document.querySelector("#finish").click()')

    expect(await waitFor(page, 'fold() && atEnd() && jump.inert')).toBe(true)

    await page.evaluate('frames()')

    expect(await page.evaluate('atEnd() && jump.inert')).toBe(true)
  },
)

const readAt = async (page: Bun.WebView, entry: number) => {
  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  return page.evaluate(`new Promise((resolve) => {
    let steps = 0
    const step = () => {
      const node = timeline.querySelector('[data-entry="${entry}"]')
      if (node && Math.abs(offset(node) - 48) < 1) return resolve(true)
      if (++steps > 400) return resolve(false)
      timeline.scrollTop += node ? offset(node) - 48 : -500
      requestAnimationFrame(() => requestAnimationFrame(step))
    }
    step()
  })`)
}

test.each([
  ['a folded message', 1140, '[data-fold="1100"]'],
  ['an unfolded part of the answer', 1240, '[data-entry="1240"]'],
])(
  'keeps the place of a reader on %s when a virtualized latest turn folds',
  async (_, entry, expected) => {
    await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

    await open(page, 'data-answers')

    expect(await readAt(page, entry)).toBe(true)

    await page.evaluate('frames()')

    await page.evaluate('document.querySelector("#finish").click()')

    expect(
      await waitFor(
        page,
        `timeline.querySelector('${expected}') &&
          Math.abs(offset(timeline.querySelector('${expected}')) - 48) < 1`,
      ),
    ).toBe(true)
  },
)

test('moves keyboard focus to the fold when its content folds or collapses', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await open(page, '')

  await page.evaluate('latest().querySelector(".work-summary").focus()')

  await page.evaluate('document.querySelector("#finish").click()')

  expect(await waitFor(page, 'fold() && document.activeElement === fold()')).toBe(true)

  await page.press('Enter')

  expect(await waitFor(page, 'latest().querySelector(".work-summary")')).toBe(true)

  await page.evaluate('latest().querySelector(".work-summary").focus()')

  await page.evaluate('fold().click()')

  expect(await waitFor(page, '!latest().querySelector(".work-summary")')).toBe(true)

  expect(await page.evaluate('document.activeElement === fold()')).toBe(true)
})

test('restores the focused copy button after revealing a repaginated answer', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await open(page, 'data-answers')

  expect(await readAt(page, 1240)).toBe(true)

  const button = '[data-entry="1240"] .copy-action button'

  await page.evaluate(`latest().querySelector('${button}').focus({ preventScroll: true })`)

  expect(
    await page.evaluate(`document.activeElement.matches('[data-page="1239"] ${button}')`),
  ).toBe(true)

  await page.evaluate('document.querySelector("#finish").click()')

  expect(
    await waitFor(page, `document.activeElement.matches('[data-page="1240"] ${button}')`),
  ).toBe(true)
})

const focusLongFold = async (page: Bun.WebView) => {
  await open(page, 'data-completed data-intermediate="110"')

  await page.click('.turn-latest .run-fold')

  expect(
    await waitFor(page, 'fold()?.ariaExpanded === "true" && document.activeElement === fold()'),
  ).toBe(true)
}

test('reveals the focused fold when a new turn moves it into virtual history', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await focusLongFold(page)

  await page.evaluate('document.querySelector("#prompt").click()')

  expect(
    await waitFor(
      page,
      `document.activeElement.matches('[data-history-window="History"] [data-fold="602"]')`,
    ),
  ).toBe(true)
})

test('cancels pending focus restoration when focus moves outside the conversation', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await focusLongFold(page)

  await page.evaluate(`(() => {
    timeline.addEventListener('harness:reveal-turn', () => {
      const other = document.querySelector('#append')
      other.focus()
      other.blur()
    }, { once: true })
    document.querySelector('#prompt').click()
  })()`)

  expect(
    await waitFor(
      page,
      `timeline.querySelector('[data-history-window="History"] [data-fold="602"]')`,
    ),
  ).toBe(true)

  expect(await page.evaluate('document.activeElement === document.body')).toBe(true)
})
