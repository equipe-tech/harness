import { expect, test } from 'bloodwright-core/runner'
import type { Page } from 'bloodwright-core/runner'

import { fixturePage, until } from '../../bloodwright.test-utils.ts'

const openPage = fixturePage(import.meta.resolve('./Conversation.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

const latestFold = '.turn-latest .run-fold'

const open = async (page: Page, attributes: string) => {
  await openPage(page, {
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
}

const clickInPlace = async (page: Page, selector: string) => {
  const target = `document.querySelector('${selector}')`

  const center = `(({ x, y, width, height }) => ({
    x: x + width / 2,
    y: y + height / 2,
  }))(${target}.getBoundingClientRect())`

  await until(
    page,
    `${target} && ((point) => ${target}.contains(document.elementFromPoint(point.x, point.y)))(${center})`,
  )

  const point = await page.evaluate<{ x: number; y: number }>(center)

  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
}

test.use({ viewport: { width: 1060, height: 633 } })

test('keeps the clicked row in place when a followed run expands, and follows again once closed', async ({
  page,
}) => {
  await open(page, 'data-completed data-tall data-answer="11"')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  await until(page, 'atEnd() && jump.inert')

  await page.evaluate('frames().then(() => { window.before = offset(fold()) })')

  expect(await page.evaluate('before > 0 && offset(latest()) < 0')).toBe(true)

  await clickInPlace(page, latestFold)

  await until(page, 'fold().ariaExpanded === "true" && !jump.inert')

  await page.evaluate('frames()')

  expect(await page.evaluate('Math.abs(offset(fold()) - before) < 1')).toBe(true)

  await clickInPlace(page, latestFold)

  await until(page, 'fold().ariaExpanded === "false" && atEnd() && jump.inert')
})

test('keeps the clicked row in place when expanding moves the turn into a virtual list', async ({
  page,
}) => {
  await open(page, 'data-completed data-intermediate="70"')

  await until(page, 'fold() && jump.inert')

  await page.evaluate('window.before = offset(fold())')

  await clickInPlace(page, latestFold)

  await until(page, 'latest().querySelector("[data-history-window]") && !jump.inert')

  await page.evaluate('frames()')

  expect(await page.evaluate('Math.abs(offset(fold()) - before) < 1')).toBe(true)

  expect(await page.evaluate('document.activeElement === fold()')).toBe(true)
})

for (const intermediate of [1, 70]) {
  test(`keeps a paused reader on the final answer when the run folds ${intermediate} intermediate messages`, async ({
    page,
  }) => {
    await open(page, `data-tall data-answer="40" data-intermediate="${intermediate}"`)

    await until(page, 'atEnd() && jump.inert && offset(answer()) < -200')

    await page.evaluate('frames().then(() => { timeline.scrollTop += offset(answer()) + 200 })')

    await until(page, '!jump.inert')

    await page.evaluate('frames().then(() => { window.before = offset(answer()) })')

    await page.locator('#finish').click()

    await until(page, 'fold() && Math.abs(offset(answer()) - before) < 1')

    await page.evaluate('frames()')

    expect(await page.evaluate('Math.abs(offset(answer()) - before) < 1 && !jump.inert')).toBe(true)
  })
}

for (const intermediate of [1, 70]) {
  test(`brings the fold to a reader whose place was among ${intermediate} messages that folded`, async ({
    page,
  }) => {
    await open(page, `data-tall data-answer="40" data-intermediate="${intermediate}"`)

    await page.evaluate('timeline.scrollTop += offset(latest()) + 500')

    await until(page, '!jump.inert && answer()')

    await page.evaluate('frames()')

    await page.locator('#finish').click()

    await until(page, 'fold() && Math.abs(offset(fold()) - 48) < 1')
  })
}

for (const intermediate of [1, 70]) {
  test(`stays at the end of the answer when the followed run folds ${intermediate} intermediate messages`, async ({
    page,
  }) => {
    await open(
      page,
      `data-tall data-answer="40" data-trailing="3" data-intermediate="${intermediate}"`,
    )

    await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

    await until(page, 'atEnd() && jump.inert')

    await page.evaluate('frames()')

    await page.locator('#finish').click()

    await until(page, 'fold() && atEnd() && jump.inert')

    await page.evaluate('frames()')

    expect(await page.evaluate('atEnd() && jump.inert')).toBe(true)
  })
}

const readAt = async (page: Page, entry: number) => {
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

test('folds earlier work under a followed run and stays at its latest update', async ({ page }) => {
  await open(page, 'data-progress')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  await until(page, 'atEnd() && jump.inert && !fold()')

  await page.evaluate('frames()')

  await page.locator('#append').click()

  await until(page, 'fold()?.ariaExpanded === "false"')

  await page.evaluate('frames()')

  expect(await page.evaluate('answer().textContent.includes("Next update 0.")')).toBe(true)

  expect(await page.evaluate('jump.inert && !latest().querySelector("[data-entry=\'700\']")')).toBe(
    true,
  )
})

test('folds nothing new while reading is paused and catches up at the end', async ({ page }) => {
  await open(page, 'data-progress')

  await page.evaluate(`(() => {
    window.update = () => latest().querySelector('[data-entry="700"]')
    timeline.scrollTop += offset(update()) + 300
  })()`)

  await until(page, '!jump.inert')

  await page.evaluate('frames().then(() => { window.before = offset(update()) })')

  await page.locator('#append').click()

  await page.locator('#append').click()

  await until(page, 'answer().dataset.entry === "910"')

  await page.evaluate('frames()')

  expect(
    await page.evaluate('!fold() && !jump.inert && Math.abs(offset(update()) - before) < 1'),
  ).toBe(true)

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  await until(page, 'fold()?.ariaExpanded === "false" && jump.inert')

  expect(
    await page.evaluate(
      '!latest().querySelector("[data-entry=\'900\']") && answer().dataset.entry === "910"',
    ),
  ).toBe(true)
})

test('keeps focus and an opened fold unchanged while the run goes on', async ({ page }) => {
  await open(page, 'data-progress')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  await until(page, 'atEnd() && jump.inert && !fold()')

  await page.evaluate('frames()')

  await page.evaluate('document.querySelector("#append").click()')

  await until(page, 'fold()')

  await page.evaluate('frames()')

  await clickInPlace(page, latestFold)

  await until(page, 'fold().ariaExpanded === "true" && !jump.inert')

  const button = '[data-entry="700"] .copy-action button'

  await page.evaluate(`latest().querySelector('${button}').focus({ preventScroll: true })`)

  await page.evaluate('document.querySelector("#append").click()')

  await until(page, 'answer().dataset.entry === "910"')

  await page.evaluate('frames()')

  expect(await page.evaluate(`document.activeElement.matches('${button}')`)).toBe(true)

  expect(await page.evaluate('fold().ariaExpanded')).toBe('true')
})

const readingPlaces = [
  { place: 'a folded message', entry: 1140, expected: '[data-fold="1100"]' },
  { place: 'an unfolded part of the answer', entry: 1240, expected: '[data-entry="1240"]' },
]

for (const { place, entry, expected } of readingPlaces) {
  test(`keeps the place of a reader on ${place} when a virtualized latest turn folds`, async ({
    page,
  }) => {
    await open(page, 'data-answers')

    expect(await readAt(page, entry)).toBe(true)

    await page.evaluate('frames()')

    await page.evaluate('document.querySelector("#finish").click()')

    await until(
      page,
      `timeline.querySelector('${expected}') &&
          Math.abs(offset(timeline.querySelector('${expected}')) - 48) < 1`,
    )
  })
}

test.describe('at phone width', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('moves keyboard focus to the fold when its content folds or collapses', async ({ page }) => {
    await open(page, '')

    await page.evaluate('latest().querySelector(".work-summary").focus()')

    await page.evaluate('document.querySelector("#finish").click()')

    await until(page, 'fold() && document.activeElement === fold()')

    await page.keyboard.press('Enter')

    await until(page, 'latest().querySelector(".work-summary")')

    await page.evaluate('latest().querySelector(".work-summary").focus()')

    await page.evaluate('fold().click()')

    await until(page, '!latest().querySelector(".work-summary")')

    expect(await page.evaluate('document.activeElement === fold()')).toBe(true)
  })
})

test('restores the focused copy button after revealing a repaginated answer', async ({ page }) => {
  await open(page, 'data-answers')

  expect(await readAt(page, 1240)).toBe(true)

  const button = '[data-entry="1240"] .copy-action button'

  await page.evaluate(`latest().querySelector('${button}').focus({ preventScroll: true })`)

  expect(
    await page.evaluate(`document.activeElement.matches('[data-page="1237"] ${button}')`),
  ).toBe(true)

  await page.evaluate('document.querySelector("#finish").click()')

  await until(page, `document.activeElement.matches('[data-page="1240"] ${button}')`)
})

const focusLongFold = async (page: Page) => {
  await open(page, 'data-completed data-intermediate="110"')

  await clickInPlace(page, latestFold)

  await until(page, 'fold()?.ariaExpanded === "true" && document.activeElement === fold()')
}

test('reveals the focused fold when a new turn moves it into virtual history', async ({ page }) => {
  await focusLongFold(page)

  await page.evaluate('document.querySelector("#prompt").click()')

  await until(
    page,
    `document.activeElement.matches('[data-history-window="History"] [data-fold="602"]')`,
  )
})

test('cancels pending focus restoration when focus moves outside the conversation', async ({
  page,
}) => {
  await focusLongFold(page)

  await page.evaluate(`(() => {
    timeline.addEventListener('harness:reveal-turn', () => {
      const other = document.querySelector('#append')
      other.focus()
      other.blur()
    }, { once: true })
    document.querySelector('#prompt').click()
  })()`)

  await until(page, `timeline.querySelector('[data-history-window="History"] [data-fold="602"]')`)

  expect(await page.evaluate('document.activeElement === document.body')).toBe(true)
})
