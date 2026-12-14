import { beforeAll, expect, test } from 'bun:test'

import { conversationFixture, waitFor } from './Conversation.window.test-utils.ts'

let fixture: string

beforeAll(async () => {
  fixture = await conversationFixture()
})

test('keeps a cut URL inert until keyboard expansion and preserves the full link across scrolling', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<title>Prompts</title><body data-long-prompts>')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.middle = () => [...timeline.querySelectorAll('.prompt-fold')].find(node => {
      const { top, bottom } = node.getBoundingClientRect()
      return top > 40 && bottom < timeline.clientHeight - 40
    })
    timeline.scrollTop = timeline.scrollHeight / 2
  })()`)

  expect(await waitFor(page, 'middle()')).toBe(true)

  await page.evaluate(`(() => {
    window.fold = middle()
    window.bubble = document.getElementById(fold.getAttribute('aria-controls'))
    fold.focus()
  })()`)

  expect(await page.evaluate('fold.ariaExpanded === "false" && !bubble.querySelector("a")')).toBe(
    true,
  )

  expect(await page.evaluate('bubble.textContent.endsWith("https://example.org/…")')).toBe(true)

  await page.press('Enter')

  expect(await waitFor(page, 'fold.ariaExpanded === "true" && bubble.querySelector("a")')).toBe(
    true,
  )

  expect(await page.evaluate('bubble.querySelector("a").getAttribute("href")')).toBe(
    'https://example.org/details',
  )

  await page.evaluate('timeline.focus({ preventScroll: true })')

  await page.evaluate('timeline.scrollTop = 0')

  expect(await waitFor(page, 'timeline.querySelector(\'[data-turn="11"]\')')).toBe(true)

  expect(await page.evaluate('fold.isConnected && fold.ariaExpanded')).toBe('true')

  await page.evaluate('fold.focus()')

  await page.press('Space')

  expect(await waitFor(page, 'fold.ariaExpanded === "false" && !bubble.querySelector("a")')).toBe(
    true,
  )
})

test('keeps completed work expanded while the reader opens and closes the long prompt', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await page.navigate(
    'data:text/html,<body data-long-prompts data-narrated data-completed data-count="2">',
  )

  await page.evaluate(fixture)

  const turn = 'document.querySelector(".turn-latest")'

  expect(await page.evaluate(`${turn}.innerText.includes("All done.")`)).toBe(true)

  expect(await page.evaluate(`${turn}.innerText.includes("Checking files.")`)).toBe(true)

  const summary = '.turn-latest .work-summary'

  expect(await page.evaluate(`document.querySelector('${summary}').ariaExpanded`)).toBe('false')

  await page.click(summary)

  expect(await waitFor(page, `${turn}.querySelectorAll(".step-glyph svg").length === 2`)).toBe(true)

  const fold = '.turn-latest .prompt-fold'

  await page.click(fold)

  expect(await waitFor(page, `${turn}.querySelector(".message-user a")`)).toBe(true)

  expect(await page.evaluate(`${turn}.innerText.includes("file-1.ts")`)).toBe(true)

  await page.click(fold)

  expect(await waitFor(page, `!${turn}.querySelector(".message-user a")`)).toBe(true)

  expect(await page.evaluate(`${turn}.querySelectorAll(".step-glyph svg").length`)).toBe(2)
})

test('keeps only the expanded prompt open when the next turn moves it into history', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 360, height: 640 })

  await page.navigate('data:text/html,<body data-long-prompts data-completed>')

  await page.evaluate(fixture)

  await page.evaluate('document.querySelector(".turn-latest .prompt-fold").click()')

  expect(await waitFor(page, 'document.querySelector(".turn-latest .message-user a")')).toBe(true)

  await page.evaluate('document.querySelector("#prompt").click()')

  const historical = 'document.querySelector(\'[data-history-window] [data-turn="601"]\')'

  expect(await waitFor(page, historical)).toBe(true)

  expect(await page.evaluate(`${historical}.querySelector(".prompt-fold").ariaExpanded`)).toBe(
    'true',
  )

  expect(await page.evaluate('document.querySelectorAll(".message-user a").length')).toBe(1)

  await page.evaluate(`${historical}.querySelector(".prompt-fold").click()`)

  expect(await waitFor(page, '!document.querySelector(".message-user a")')).toBe(true)
})

test('carries wrapping only to the matching saved block, not the next draft', async () => {
  await using page = new Bun.WebView({ backend: 'chrome', width: 1060, height: 720 })

  await page.navigate('data:text/html,<body data-code data-count="1">')

  await page.evaluate(fixture)

  await page.evaluate(`(() => {
    window.wraps = () => [...document.querySelectorAll('.turn-latest [aria-label="Wrap lines"]')]
    window.choices = () => wraps().map(button => button.ariaPressed)
    wraps()[0].click()
    wraps()[1].click()
  })()`)

  expect(await waitFor(page, 'choices().join() === "true,true,false"')).toBe(true)

  await page.evaluate('document.querySelector("#save").click()')

  expect(await waitFor(page, 'wraps().length === 6')).toBe(true)

  expect(await page.evaluate('choices()')).toEqual([
    'false',
    'true',
    'false',
    'false',
    'false',
    'false',
  ])

  await page.evaluate('wraps()[1].click()')

  expect(await waitFor(page, 'choices().every(value => value === "false")')).toBe(true)
})
