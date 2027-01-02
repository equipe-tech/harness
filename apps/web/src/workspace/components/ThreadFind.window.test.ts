import { expect, test } from 'bun:test'

import { serveBrowserFixture, waitFor } from '../../browser.test-utils.ts'

const openPage = serveBrowserFixture(import.meta.resolve('./ThreadFind.window.fixture.ts'), {
  stylesheets: ['tokens', 'styles', 'message-file', 'math', 'mermaid', 'visuals', 'thread-find'],
  extraCss: 'main.sheet { height: 100dvh; }',
})

const open = async (query: string) => {
  const page = await openPage({ width: 1060, height: 720 })

  await page.evaluate(`(() => {
    window.timeline = document.querySelector('.timeline')
    window.input = () => document.querySelector('.thread-find input')
    window.count = () => document.querySelector('.thread-find-count')?.textContent
    window.active = () => [...(CSS.highlights.get('thread-find-active') ?? [])][0]
    window.atom = () => document.querySelector('[data-thread-find-match="active"]')
    window.target = () => active() ?? atom()
    window.visible = () => {
      const box = target()?.getBoundingClientRect()
      const view = timeline.getBoundingClientRect()
      return box !== undefined && box.height > 0 && box.top >= view.top && box.bottom <= view.bottom
    }
    window.type = (value) => {
      input().value = value
      input().dispatchEvent(new InputEvent('input', { bubbles: true }))
    }
    window.press = (key, init = {}) =>
      input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  })()`)

  expect(await waitFor(page, 'timeline.scrollTop > 0')).toBe(true)

  await page.evaluate('document.querySelector("#open").focus()')

  await page.evaluate('document.querySelector("#open").click()')

  expect(await waitFor(page, 'document.activeElement === input()')).toBe(true)

  await page.evaluate(`type(${JSON.stringify(query)})`)

  return page
}

const step = async (page: Bun.WebView, label: string, text: string, back = false) => {
  await page.evaluate(`press('Enter', { shiftKey: ${back} })`)

  expect(await waitFor(page, `count() === ${JSON.stringify(label)} && visible()`)).toBe(true)

  expect(await page.evaluate('target().startContainer.parentElement.textContent')).toContain(text)
}

test('counts unmounted and folded matches, opens their folds and wraps', async () => {
  const page = await open('needle')

  expect(await waitFor(page, 'count() === "5 of 5" && visible()')).toBe(true)

  expect(await page.evaluate('document.querySelector(\'[data-entry="1004"]\')')).toBeNull()

  await step(page, '1 of 5', 'buried prompt needle')

  await step(page, '2 of 5', 'Narration with a folded needle.')

  await step(page, '3 of 5', 'Visible needle.')

  await step(page, '4 of 5', 'request needle')

  await step(page, '3 of 5', 'Visible needle.', true)
})

test('reaches a counted match in every kind of rendered Markdown', async () => {
  const page = await open('sample')

  expect(await waitFor(page, String.raw`/^1 of \d+$/.test(count()) && visible()`)).toBe(true)

  const total = Number((await page.evaluate<string>('count()')).split(' ').at(-1))

  expect(total).toBe(20)

  const seen: Array<string> = []

  for (let index = 1; index <= total; index += 1) {
    expect(await waitFor(page, `count() === "${index} of ${total}" && visible()`)).toBe(true)

    seen.push(
      await page.evaluate<string>(
        'active() ? active().toString() : "atom:" + atom().dataset.threadFindAtom',
      ),
    )

    await page.evaluate("press('Enter')")
  }

  expect(seen.filter((text) => text !== 'sample')).toEqual(['atom:sample', 'atom:acme/sample#7'])
})

test('follows a streamed reply and its saved message without moving the reader', async () => {
  const page = await open('needle')

  expect(await waitFor(page, 'count() === "5 of 5" && visible()')).toBe(true)

  await page.evaluate('void (window.before = target().getBoundingClientRect().top)')

  await page.evaluate('document.querySelector("#stream").click()')

  await page.evaluate('document.querySelector("#stream").click()')

  expect(
    await waitFor(page, 'count() === "5 of 7" && CSS.highlights.get("thread-find").size >= 2'),
  ).toBe(true)

  await page.evaluate('document.querySelector("#save").click()')

  expect(
    await waitFor(
      page,
      'count() === "5 of 7" && !document.querySelector("[data-thread-find-row]") && CSS.highlights.get("thread-find").size >= 2',
    ),
  ).toBe(true)

  expect(await page.evaluate('Math.abs(target().getBoundingClientRect().top - before) < 1')).toBe(
    true,
  )

  expect(await page.evaluate('document.querySelector("[aria-live=polite]").textContent')).toBe(
    '5 of 5',
  )
})

test('ignores keys of an input method, and returns focus and clears highlights on Escape', async () => {
  const page = await open('needle')

  expect(await waitFor(page, 'count() === "5 of 5"')).toBe(true)

  await page.evaluate("press('Enter', { isComposing: true })")

  await page.evaluate("press('Escape', { isComposing: true })")

  await page.evaluate('document.querySelector("#open").click()')

  expect(await waitFor(page, 'input().selectionEnd - input().selectionStart === 6')).toBe(true)

  expect(await page.evaluate('count()')).toBe('5 of 5')

  await page.evaluate("press('Escape')")

  expect(await waitFor(page, '!input() && document.activeElement.id === "open"')).toBe(true)

  expect(await page.evaluate('CSS.highlights.has("thread-find-active")')).toBe(false)
})
