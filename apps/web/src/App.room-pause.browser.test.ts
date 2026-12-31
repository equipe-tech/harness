import { expect, test } from 'bun:test'

import { element, focused, mounted, post } from './App.room-page.fixture.ts'

const resume = '.room-paused button'
const last = '.room-log [aria-posinset="50"]'

test('a deadline can end before the first post and still return focus to the empty log', async () => {
  const { page, click, until } = await mounted(360, '<body data-posts="0">', 660)

  await click('[aria-label="Open room"]')

  await until(`!!${element('.room-empty')}`)

  await page.evaluate("document.dispatchEvent(new Event('pause-deadline'))")

  await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })

  try {
    await click(resume)

    await until(`!!${element('.room-menu [role="menuitem"]')}`)

    expect(
      await page.evaluate(
        `Math.min(...Array.from(document.querySelectorAll('.room-paused button, .room-menu [role="menuitem"]'), node => node.offsetHeight))`,
      ),
    ).toBeGreaterThanOrEqual(44)

    await page.press('End')

    await page.press('Enter')

    await until(
      `!${element(resume)} && ${element('.room-state')}?.textContent.startsWith('Pauses by ')`,
    )

    expect(await page.evaluate(focused('.room-scroll'))).toBe(true)
  } finally {
    await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
  }
})

test('a 360px pause keeps the question, log and draft in reach and Continue returns focus to the log', async () => {
  const { page, click, until } = await mounted(360, '<body>', 660)

  await click('[aria-label="Open room"]')

  await until(`!!${element('.room-status .question-card')} && !!${element(last)}`)

  await page.evaluate(`(window.editor = ${element(post)}).focus()`)

  await page.cdp('Input.insertText', { text: 'Keep this' })

  await page.press('ArrowLeft')

  await until('getSelection().focusOffset === 8')

  await page.evaluate("document.dispatchEvent(new Event('pause-count'))")

  await until(`!!${element(resume)}`)

  expect(
    await page.evaluate(
      `[editor === ${element(post)}, ${focused(post)}, editor.textContent, getSelection().focusOffset]`,
    ),
  ).toEqual([true, true, 'Keep this', 8])

  await until(`(() => {
    const log = ${element('.room-log')}.getBoundingClientRect()
    const reader = ${element('.room-scroll')}.getBoundingClientRect()
    const end = ${element(last)}.getBoundingClientRect()
    const input = ${element(post)}.getBoundingClientRect()
    const button = ${element(resume)}.getBoundingClientRect()
    const actions = ${element('.room-status .question-actions')}.getBoundingClientRect()
    return log.height >= 160 && actions.top > 0 && actions.bottom <= log.top &&
      end.top >= reader.top && end.bottom <= reader.bottom + 1 &&
      button.top >= log.bottom && button.bottom <= input.top && input.bottom <= innerHeight &&
      document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll('.room, .room-status, .room-scroll, .room-compose, .room-paused')].every(node => node.scrollWidth <= node.clientWidth)
  })()`)

  await page.evaluate(`${element(resume)}.focus()`)

  await page.press('Enter')

  await until(`!!${element('.room-menu [role="menuitem"]')}`)

  await page.press('Home')

  await page.press('Enter')

  await until(`!${element(resume)}`)

  expect(await page.evaluate(`[${focused('.room-scroll')}, ${element(post)}.textContent]`)).toEqual(
    [true, 'Keep this'],
  )
})

test('a reset elsewhere moves focus from the open Continue menu to the log', async () => {
  const { page, click, until } = await mounted(1440, '<body>', 800)

  await click('[aria-label="Open room for Checkout"]')

  await until(`!!${element(last)}`)

  await page.evaluate("document.dispatchEvent(new Event('pause-count'))")

  await until(`!!${element(resume)}`)

  await page.evaluate(`${element(resume)}.focus()`)

  await page.press('Enter')

  await until("!!document.activeElement.closest('.room-paused .room-menu')")

  await page.evaluate("document.dispatchEvent(new Event('reset-count'))")

  await until(`!${element('.room-paused')}`)

  expect(await page.evaluate(focused('.room-scroll'))).toBe(true)
})
