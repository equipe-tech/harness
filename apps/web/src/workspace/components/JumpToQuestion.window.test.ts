import { expect, test } from 'bun:test'

import { waitFor } from '../../browser.test-utils.ts'
import { alignedTurn, conversationBrowser } from './Conversation.window.test-utils.ts'

const openPage = conversationBrowser()

const openConversation = async (body: string) => {
  const page = await openPage({
    width: 360,
    height: 640,
    head: '<title>Question</title>',
    body,
    reducedMotion: 'reduce',
  })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.pill = document.querySelector('.jump-question')
    window.latest = document.querySelector('.jump-latest')
    window.label = () => pill.querySelector('button')?.ariaLabel
  })()`)

  expect(await waitFor(page, 'timeline.matches("[data-following], [data-paused]")')).toBe(true)

  await page.evaluate(
    'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  )

  return page
}

test('names the passed question only away from the end, then returns to it', async () => {
  const page = await openConversation('<body data-paged data-completed data-count="2">')

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight')

  expect(await waitFor(page, 'timeline.scrollTop > 0 && latest.inert && pill.inert')).toBe(true)

  await page.evaluate('timeline.scrollTop -= 200')

  expect(
    await waitFor(
      page,
      '!pill.inert && !latest.inert && label() === "Jump to question: Latest task"',
    ),
  ).toBe(true)

  await page.evaluate("pill.querySelector('button').click()")

  expect(
    await waitFor(page, `pill.inert && ${alignedTurn("timeline.querySelector('.turn-latest')")}`),
  ).toBe(true)
})

test('returns from a continued run to an unmounted question', async () => {
  const page = await openConversation('<body data-zen data-lead="12">')

  const question = `timeline.querySelector('[data-turn="25"]')`

  await page.evaluate(`(() => {
    timeline.scrollTop = timeline.scrollHeight / 2
    window.covers = node => {
      const { top, bottom } = node.getBoundingClientRect()
      const box = timeline.getBoundingClientRect()
      return top < box.top + 48 && bottom > box.top + 48
    }
  })()`)

  expect(
    await waitFor(
      page,
      `[...timeline.querySelectorAll('[data-continued="27"]')].some(covers) && !${question} &&
       !pill.inert && label() === 'Jump to question: Task 12'`,
    ),
  ).toBe(true)

  await page.evaluate("pill.querySelector('button').click()")

  expect(await waitFor(page, `pill.inert && ${alignedTurn(question)}`)).toBe(true)
})

test('names the question of the first visible reply while the next prompt is near the top', async () => {
  const page = await openConversation('<body data-short data-tall data-completed>')

  const next = `timeline.querySelector('[data-turn="7"]')`

  await page.evaluate('timeline.scrollTop = 0')

  expect(await waitFor(page, next)).toBe(true)

  await page.evaluate(
    `timeline.scrollTop += ${next}.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 110`,
  )

  expect(await waitFor(page, '!pill.inert && label() === "Jump to question: Task 2"')).toBe(true)
})

test('moves keyboard focus to the timeline when the pill closes', async () => {
  const page = await openConversation('<body data-paged data-completed data-count="2">')

  await page.evaluate('timeline.scrollTop -= 200')

  expect(await waitFor(page, '!pill.inert')).toBe(true)

  await page.evaluate("pill.querySelector('button').focus()")

  await page.press('Enter')

  expect(await waitFor(page, 'pill.inert && document.activeElement === timeline')).toBe(true)
})
