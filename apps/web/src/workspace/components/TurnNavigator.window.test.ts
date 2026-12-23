import { expect, test } from 'bun:test'

import { waitFor } from '../../browser.test-utils.ts'
import { conversationBrowser } from './Conversation.window.test-utils.ts'

const openPage = conversationBrowser()

const interruptGlide = async (selector: string) => {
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
    window.current = () => document.querySelector('.turn-dash[aria-current="true"]')?.ariaLabel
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
      document.querySelector('${selector}').click()
    })
    document.querySelector('[aria-label="Task 60"]').click()
  })()`)

  expect(await waitFor(page, 'interrupted && settled')).toBe(true)

  return page
}

test('aligns the second offscreen turn when its rail jump interrupts a glide', async () => {
  const page = await interruptGlide('[aria-label="Task 21"]')

  expect(await page.evaluate('unmounted')).toBe(true)

  expect(
    await waitFor(
      page,
      `aligned(timeline.querySelector('[data-turn="43"]')) && current() === "Task 21"`,
    ),
  ).toBe(true)
})

test('stays with the new prompt when it interrupts a smooth rail jump', async () => {
  const page = await interruptGlide('#prompt')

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
    window.current = () => document.querySelector('.turn-dash[aria-current="true"]')?.ariaLabel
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
      'timeline.scrollTop > 0 && document.querySelector(".turn-dash[aria-current]")',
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
    document.querySelector('[aria-label="Task 2"]').click()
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
