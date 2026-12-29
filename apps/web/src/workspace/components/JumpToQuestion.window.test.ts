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

test('returns from a continued run to the question that started it', async () => {
  const page = await openConversation('<body data-zen>')

  expect(await waitFor(page, 'timeline.scrollTop > 0')).toBe(true)

  await page.evaluate('timeline.scrollTop = timeline.scrollHeight / 2')

  expect(await waitFor(page, '!pill.inert && label() === "Jump to question: Task 0"')).toBe(true)

  await page.evaluate("pill.querySelector('button').click()")

  expect(
    await waitFor(
      page,
      `pill.inert && ${alignedTurn(`timeline.querySelector('[data-turn="1"]')`)}`,
    ),
  ).toBe(true)
})
