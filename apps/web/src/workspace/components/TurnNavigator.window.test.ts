import { expect, test } from 'bun:test'

import { waitFor } from '../../browser.test-utils.ts'
import { conversationBrowser, currentTurn, pickTurn } from './Conversation.window.test-utils.ts'

const openPage = conversationBrowser()

const interruptGlide = async (interrupt: string) => {
  const page = await openPage({
    width: 1060,
    height: 720,
    head: '<title>Retarget</title>',
    body: '<body data-completed data-tall>',
    reducedMotion: 'no-preference',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.aligned = node => node && Math.abs(
      node.getBoundingClientRect().top - timeline.getBoundingClientRect().top -
      parseFloat(getComputedStyle(node).scrollMarginBlockStart)
    ) < 1
    window.current = () => ${currentTurn}
  })()`)

  expect(await waitFor(page, 'timeline.scrollTop > 0 && current() === "Latest task"')).toBe(true)

  await page.evaluate(`(() => {
    const from = timeline.scrollTop
    window.interrupted = false
    window.settled = false
    timeline.addEventListener('scroll', () => {
      if (interrupted || timeline.scrollTop >= from - 100 || timeline.scrollTop <= from / 2) return
      if (!timeline.querySelector('[data-turn="121"]')) return
      window.interrupted = true
      window.unmounted = !timeline.querySelector('[data-turn="43"]')
      timeline.addEventListener('scrollend', () => {
        requestAnimationFrame(() => { window.settled = true })
      }, { once: true })
      ${interrupt}
    })
    ${pickTurn(60)}
  })()`)

  expect(await waitFor(page, 'interrupted && settled')).toBe(true)

  return page
}

test('aligns the second offscreen turn when its rail jump interrupts a glide', async () => {
  const page = await interruptGlide(pickTurn(21))

  expect(await page.evaluate('unmounted')).toBe(true)

  expect(
    await waitFor(
      page,
      `aligned(timeline.querySelector('[data-turn="43"]')) && current() === "Task 21"`,
    ),
  ).toBe(true)
})

test('stays with the new prompt when it interrupts a smooth rail jump', async () => {
  const page = await interruptGlide("document.querySelector('#prompt').click()")

  expect(
    await waitFor(
      page,
      `aligned(timeline.querySelector('.turn-latest')) && current() === "Next task"`,
    ),
  ).toBe(true)
})

test('marks the historical Zen continuation current after its first page unmounts', async () => {
  const page = await openPage({
    width: 1060,
    height: 720,
    head: '<title>Zen</title>',
    body: '<body data-zen>',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.current = () => ${currentTurn}
    window.inContinuation = () => [...timeline.querySelectorAll('[data-continued="3"]')].some(row => {
      const viewport = timeline.getBoundingClientRect()
      const { top, bottom } = row.getBoundingClientRect()
      return top > viewport.top && bottom < viewport.bottom
    })
  })()`)

  expect(await waitFor(page, 'timeline.scrollTop > 0 && current() === "Latest task"')).toBe(true)

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight / 2')

  expect(await waitFor(page, 'inContinuation() && current() === "Run continued."')).toBe(true)

  expect(await page.evaluate(`timeline.querySelector('[data-turn="3"]')`)).toBeNull()
})

test('finishes a smooth rail jump in a short conversation while the latest run folds', async () => {
  const page = await openPage({
    width: 1060,
    height: 720,
    body: '<body data-short data-tall data-narrated data-summary data-count="2" data-answer="40">',
    reducedMotion: 'no-preference',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    timeline.style.overflowAnchor = 'none'
    window.fold = () => timeline.querySelector('.turn-latest .run-fold')
  })()`)

  expect(
    await waitFor(
      page,
      'timeline.scrollTop > 0 && document.querySelector(".turn-mark[data-current]")',
    ),
  ).toBe(true)

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  expect(await waitFor(page, "document.querySelector('.jump-latest').inert")).toBe(true)

  await page.evaluate(`(() => {
    const from = timeline.scrollTop
    window.folding = false
    timeline.addEventListener('scroll', () => {
      if (folding || timeline.scrollTop > from - 100) return
      window.folding = true
      document.querySelector('#finish').click()
    })
    ${pickTurn(2)}
  })()`)

  expect(
    await waitFor(
      page,
      `fold() && Math.abs(
        timeline.querySelector('[data-turn="5"]').getBoundingClientRect().top -
        timeline.getBoundingClientRect().top -
        parseFloat(getComputedStyle(timeline.querySelector('[data-turn="5"]')).scrollMarginBlockStart)
      ) < 1`,
    ),
  ).toBe(true)

  expect(await page.evaluate("timeline.querySelector('[data-history-window]')")).toBeNull()
})

test('keeps a long rail whole and marks every turn in view', async () => {
  const page = await openPage({
    width: 1060,
    height: 720,
    head: '<title>Rail</title>',
    body: '<body data-completed>',
    reducedMotion: 'reduce',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.nav = document.querySelector('.turn-navigator')
    window.rail = document.querySelector('.turn-rail')
    window.inside = node => {
      const box = node.getBoundingClientRect()
      const bounds = nav.getBoundingClientRect()
      return box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1
    }
    window.marks = () => [...rail.querySelectorAll('.turn-mark')]
    window.prompt = () => rail.querySelector('.turn-prompt').textContent
  })()`)

  expect(
    await waitFor(
      page,
      'timeline.scrollTop > 0 && prompt() === "Latest task" && marks().every(mark => inside(mark) && mark.offsetHeight >= 5)',
    ),
  ).toBe(true)

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight / 2')

  expect(
    await waitFor(page, 'marks().filter(mark => mark.matches("[data-visible]")).length > 1'),
  ).toBe(true)
})

const openShortRail = async () => {
  const page = await openPage({
    width: 1060,
    height: 720,
    head: '<title>Visible turns</title>',
    body: '<body data-short data-reading data-completed>',
    reducedMotion: 'reduce',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.usable = () => {
      const { paddingTop, paddingBottom } = getComputedStyle(timeline.querySelector('.timeline-content'))
      const { top } = timeline.getBoundingClientRect()
      return { top: top + parseFloat(paddingTop), bottom: top + timeline.clientHeight - parseFloat(paddingBottom) }
    }
    window.box = turn => timeline.querySelector('[data-turn="' + turn + '"]').getBoundingClientRect()
    window.marked = () => [...document.querySelectorAll('.turn-mark')].flatMap((mark, index) =>
      mark.matches('[data-visible]') ? [index] : [])
  })()`)

  expect(await waitFor(page, 'timeline.scrollTop > 0 && marked().includes(12)')).toBe(true)

  await page.evaluate('timeline.scrollTop += box(5).bottom - usable().top + 4')

  expect(await waitFor(page, 'marked().includes(3)')).toBe(true)

  return page
}

test('leaves out a turn that ends above the reading area', async () => {
  const page = await openShortRail()

  expect(await page.evaluate('box(5).bottom < usable().top && box(7).top > usable().top')).toBe(
    true,
  )

  expect(await waitFor(page, 'marked()[0] === 3')).toBe(true)
})

test('unmarks a turn that a shorter timeline pushes out of view', async () => {
  const page = await openShortRail()

  await page.evaluate('window.before = marked().at(-1)')

  await page.evaluate("document.querySelector('.sheet').style.height = '360px'")

  expect(await waitFor(page, 'box(9).top > usable().bottom && marked().join() === "3"')).toBe(true)

  expect(await page.evaluate('before')).toBeGreaterThan(3)
})

test('previews the turn under the pointer, then jumps to it on click', async () => {
  const page = await openShortRail()

  await page.evaluate(`(() => {
    const rail = document.querySelector('.turn-rail')
    const { top, height } = rail.getBoundingClientRect()
    rail.dispatchEvent(new PointerEvent('pointermove', { clientY: top + height / 2 }))
  })()`)

  expect(
    await waitFor(
      page,
      `getComputedStyle(document.querySelector('.turn-preview')).display === 'flex' &&
       ${currentTurn} === 'Task 6' &&
       document.querySelector('.turn-position').textContent === '7 / 13'`,
    ),
  ).toBe(true)

  await page.click('.turn-rail')

  expect(
    await waitFor(
      page,
      `Math.abs(
        box(13).top - timeline.getBoundingClientRect().top -
        parseFloat(getComputedStyle(timeline.querySelector('[data-turn="13"]')).scrollMarginBlockStart)
      ) < 1`,
    ),
  ).toBe(true)
})

test('jumps with Enter pressed right after the arrow keys', async () => {
  const page = await openPage({
    width: 1060,
    height: 720,
    head: '<title>Rail keys</title>',
    body: '<body data-completed>',
    reducedMotion: 'reduce',
  })

  await page.evaluate("window.timeline = document.querySelector('.timeline')")

  expect(await waitFor(page, `timeline.scrollTop > 0 && ${currentTurn} === 'Latest task'`)).toBe(
    true,
  )

  await page.evaluate("document.querySelector('.turn-rail').focus()")

  await page.press('Home')

  await page.press('ArrowDown')

  await page.press('ArrowDown')

  await page.press('Enter')

  expect(
    await waitFor(
      page,
      `(() => {
        const turn = timeline.querySelector('[data-turn="5"]')
        return turn && Math.abs(
          turn.getBoundingClientRect().top - timeline.getBoundingClientRect().top -
          parseFloat(getComputedStyle(turn).scrollMarginBlockStart)
        ) < 1
      })() && !document.querySelector('.turn-rail').matches('[data-selecting]')`,
    ),
  ).toBe(true)
})
