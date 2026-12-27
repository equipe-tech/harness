import { expect, test } from 'bun:test'

import { waitFor } from '../../browser.test-utils.ts'
import { conversationBrowser } from './Conversation.window.test-utils.ts'

const openPage = conversationBrowser()

const open = async (attributes: string, width = 1060, height = 720) => {
  const page = await openPage({
    width,
    height,
    body: `<body data-narrated data-summary data-count="2" ${attributes}>`,
  })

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

  return page
}

test('keeps the clicked row in place when a followed run expands, and follows again once closed', async () => {
  const page = await open('data-completed data-tall data-answer="11"')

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
  const page = await open('data-completed data-intermediate="70"')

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
    const page = await open(`data-tall data-answer="40" data-intermediate="${intermediate}"`)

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
    const page = await open(`data-tall data-answer="40" data-intermediate="${intermediate}"`)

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
    const page = await open(
      `data-tall data-answer="40" data-trailing="3" data-intermediate="${intermediate}"`,
    )

    await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

    expect(await waitFor(page, 'atEnd() && jump.inert')).toBe(true)

    await page.evaluate('frames()')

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

test('folds earlier work under a followed run and stays at its latest update', async () => {
  const page = await open('data-progress')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  expect(await waitFor(page, 'atEnd() && jump.inert && !fold()')).toBe(true)

  await page.evaluate('frames()')

  await page.evaluate('document.querySelector("#append").click()')

  expect(await waitFor(page, 'fold()?.ariaExpanded === "false"')).toBe(true)

  await page.evaluate('frames()')

  expect(await page.evaluate('answer().textContent.includes("Next update 0.")')).toBe(true)

  expect(await page.evaluate('jump.inert && !latest().querySelector("[data-entry=\'700\']")')).toBe(
    true,
  )
})

test('folds nothing new while reading is paused and catches up at the end', async () => {
  const page = await open('data-progress')

  await page.evaluate(`(() => {
    window.update = () => latest().querySelector('[data-entry="700"]')
    timeline.scrollTop += offset(update()) + 300
  })()`)

  expect(await waitFor(page, '!jump.inert')).toBe(true)

  await page.evaluate('frames().then(() => { window.before = offset(update()) })')

  await page.evaluate('document.querySelector("#append").click()')

  await page.evaluate('document.querySelector("#append").click()')

  expect(await waitFor(page, 'answer().dataset.entry === "910"')).toBe(true)

  await page.evaluate('frames()')

  expect(
    await page.evaluate('!fold() && !jump.inert && Math.abs(offset(update()) - before) < 1'),
  ).toBe(true)

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  expect(await waitFor(page, 'fold()?.ariaExpanded === "false" && jump.inert')).toBe(true)

  expect(
    await page.evaluate(
      '!latest().querySelector("[data-entry=\'900\']") && answer().dataset.entry === "910"',
    ),
  ).toBe(true)
})

test('keeps focus and an opened fold unchanged while the run goes on', async () => {
  const page = await open('data-progress')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  expect(await waitFor(page, 'atEnd() && jump.inert && !fold()')).toBe(true)

  await page.evaluate('frames()')

  await page.evaluate('document.querySelector("#append").click()')

  expect(await waitFor(page, 'fold()')).toBe(true)

  await page.evaluate('frames()')

  await page.click('.turn-latest .run-fold')

  expect(await waitFor(page, 'fold().ariaExpanded === "true" && !jump.inert')).toBe(true)

  const button = '[data-entry="700"] .copy-action button'

  await page.evaluate(`latest().querySelector('${button}').focus({ preventScroll: true })`)

  await page.evaluate('document.querySelector("#append").click()')

  expect(await waitFor(page, 'answer().dataset.entry === "910"')).toBe(true)

  await page.evaluate('frames()')

  expect(await page.evaluate(`document.activeElement.matches('${button}')`)).toBe(true)

  expect(await page.evaluate('fold().ariaExpanded')).toBe('true')
})

test.each([
  ['a folded message', 1140, '[data-fold="1100"]'],
  ['an unfolded part of the answer', 1240, '[data-entry="1240"]'],
])(
  'keeps the place of a reader on %s when a virtualized latest turn folds',
  async (_, entry, expected) => {
    const page = await open('data-answers')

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
  const page = await open('', 360, 640)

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
  const page = await open('data-answers')

  expect(await readAt(page, 1240)).toBe(true)

  const button = '[data-entry="1240"] .copy-action button'

  await page.evaluate(`latest().querySelector('${button}').focus({ preventScroll: true })`)

  expect(
    await page.evaluate(`document.activeElement.matches('[data-page="1237"] ${button}')`),
  ).toBe(true)

  await page.evaluate('document.querySelector("#finish").click()')

  expect(
    await waitFor(page, `document.activeElement.matches('[data-page="1240"] ${button}')`),
  ).toBe(true)
})

const focusLongFold = async () => {
  const page = await open('data-completed data-intermediate="110"')

  await page.click('.turn-latest .run-fold')

  expect(
    await waitFor(page, 'fold()?.ariaExpanded === "true" && document.activeElement === fold()'),
  ).toBe(true)

  return page
}

test('reveals the focused fold when a new turn moves it into virtual history', async () => {
  const page = await focusLongFold()

  await page.evaluate('document.querySelector("#prompt").click()')

  expect(
    await waitFor(
      page,
      `document.activeElement.matches('[data-history-window="History"] [data-fold="602"]')`,
    ),
  ).toBe(true)
})

test('cancels pending focus restoration when focus moves outside the conversation', async () => {
  const page = await focusLongFold()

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
