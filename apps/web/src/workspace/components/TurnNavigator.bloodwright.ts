import { expect, test } from 'bloodwright-core/runner'
import type { Page } from 'bloodwright-core/runner'

import { emulateMedia, fixturePage, until } from '../../bloodwright.test-utils.ts'
import { alignedTurn, currentTurn, pickTurn } from './Conversation.turns.test-utils.ts'

const open = fixturePage(import.meta.resolve('./Conversation.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

test.use({ viewport: { width: 1060, height: 720 } })

const interruptGlide = async (page: Page, interrupt: string) => {
  await emulateMedia(page, { 'prefers-reduced-motion': 'no-preference' })

  await open(page, { body: '<body data-completed data-tall>' })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.aligned = node => ${alignedTurn('node')}
    window.current = () => ${currentTurn}
  })()`)

  await until(page, 'timeline.scrollTop > 0 && current() === "Latest task"')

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

  await until(page, 'interrupted && settled')
}

test('aligns the second offscreen turn when its rail jump interrupts a glide', async ({ page }) => {
  await interruptGlide(page, pickTurn(21))

  expect(await page.evaluate('unmounted')).toBe(true)

  await until(
    page,
    `aligned(timeline.querySelector('[data-turn="43"]')) && current() === "Task 21"`,
  )
})

test('stays with the new prompt when it interrupts a smooth rail jump', async ({ page }) => {
  await interruptGlide(page, "document.querySelector('#prompt').click()")

  await until(page, `aligned(timeline.querySelector('.turn-latest')) && current() === "Next task"`)
})

test('marks the historical Zen continuation current after its first page unmounts', async ({
  page,
}) => {
  await open(page, { body: '<body data-zen>' })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.current = () => ${currentTurn}
    window.inContinuation = () => [...timeline.querySelectorAll('[data-continued="3"]')].some(row => {
      const viewport = timeline.getBoundingClientRect()
      const { top, bottom } = row.getBoundingClientRect()
      return top > viewport.top && bottom < viewport.bottom
    })
  })()`)

  await until(page, 'timeline.scrollTop > 0 && current() === "Latest task"')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight / 2')

  await until(page, 'inContinuation() && current() === "Run continued."')

  expect(await page.evaluate(`timeline.querySelector('[data-turn="3"]')`)).toBe(null)
})

test('finishes a smooth rail jump in a short conversation while the latest run folds', async ({
  page,
}) => {
  await emulateMedia(page, { 'prefers-reduced-motion': 'no-preference' })

  await open(page, {
    body: '<body data-short data-tall data-narrated data-summary data-count="2" data-answer="40">',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    timeline.style.overflowAnchor = 'none'
    window.fold = () => timeline.querySelector('.turn-latest .run-fold')
  })()`)

  await until(page, 'timeline.scrollTop > 0 && document.querySelector(".turn-mark[data-current]")')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  await until(page, "document.querySelector('.jump-latest').inert")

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

  await until(page, `fold() && ${alignedTurn(`timeline.querySelector('[data-turn="5"]')`)}`)

  expect(await page.evaluate("timeline.querySelector('[data-history-window]')")).toBe(null)
})

test('keeps a long rail whole and marks every turn in view', async ({ page }) => {
  await emulateMedia(page, { 'prefers-reduced-motion': 'reduce' })

  await open(page, { body: '<body data-completed>' })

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

  await until(
    page,
    'timeline.scrollTop > 0 && prompt() === "Latest task" && marks().every(mark => inside(mark) && mark.offsetHeight >= 5)',
  )

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight / 2')

  await until(page, 'marks().filter(mark => mark.matches("[data-visible]")).length > 1')
})

const openShortRail = async (page: Page) => {
  await emulateMedia(page, { 'prefers-reduced-motion': 'reduce' })

  await open(page, { body: '<body data-short data-reading data-completed>' })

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

  await until(page, 'timeline.scrollTop > 0 && marked().includes(12)')

  await page.evaluate('timeline.scrollTop += box(5).bottom - usable().top + 4')

  await until(page, 'marked().includes(3)')
}

test('leaves out a turn that ends above the reading area', async ({ page }) => {
  await openShortRail(page)

  expect(await page.evaluate('box(5).bottom < usable().top && box(7).top > usable().top')).toBe(
    true,
  )

  await until(page, 'marked()[0] === 3')
})

test('unmarks a turn that a shorter timeline pushes out of view', async ({ page }) => {
  await openShortRail(page)

  await page.evaluate('window.before = marked().at(-1)')

  await page.evaluate("document.querySelector('.sheet').style.height = '360px'")

  await until(page, 'box(9).top > usable().bottom && marked().join() === "3"')

  expect(await page.evaluate('before > 3')).toBe(true)
})

test('previews the turn under the pointer, then jumps to it on click', async ({ page }) => {
  await openShortRail(page)

  await page.evaluate(`(() => {
    const rail = document.querySelector('.turn-rail')
    const { top, height } = rail.getBoundingClientRect()
    rail.dispatchEvent(new PointerEvent('pointermove', { clientY: top + height / 2 }))
  })()`)

  await until(
    page,
    `getComputedStyle(document.querySelector('.turn-preview')).display === 'flex' &&
       ${currentTurn} === 'Task 6' &&
       document.querySelector('.turn-position').textContent === '7 / 13'`,
  )

  await page.locator('.turn-rail').click()

  await until(page, alignedTurn(`timeline.querySelector('[data-turn="13"]')`))
})

test('jumps with Enter pressed right after the arrow keys', async ({ page }) => {
  await emulateMedia(page, { 'prefers-reduced-motion': 'reduce' })

  await open(page, { body: '<body data-completed>' })

  await page.evaluate("window.timeline = document.querySelector('.timeline')")

  await until(page, `timeline.scrollTop > 0 && ${currentTurn} === 'Latest task'`)

  await page.locator('.turn-rail').press('Home')

  await page.keyboard.press('ArrowDown')

  await page.keyboard.press('ArrowDown')

  await page.keyboard.press('Enter')

  await until(
    page,
    `${alignedTurn(`timeline.querySelector('[data-turn="5"]')`)} && !document.querySelector('.turn-rail').matches('[data-selecting]')`,
  )
})
