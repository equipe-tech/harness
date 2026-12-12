import { beforeAll, expect, test } from 'bun:test'

import { conversationFixture, waitFor } from './Conversation.window.test-utils.ts'

let fixture: string

beforeAll(async () => {
  fixture = await conversationFixture()
})

test('marks the historical Zen continuation current after its first page unmounts', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await page.navigate('data:text/html,<title>Zen</title><body data-zen>')

  await page.evaluate(fixture)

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
