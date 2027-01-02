import { expect, test } from 'bun:test'

import {
  chips,
  citationThread,
  cite,
  comment,
  field,
  lastReply,
  selectText,
} from './citations.test-utils.ts'

const openThread = citationThread()

const popup = "document.querySelector('.citation-comment')"
const save = "document.querySelector('[data-citation-save]')"
const pencil = "document.querySelector('.citation-chip-comment')"
const timeline = "document.querySelector('main > .timeline')"
const quote = "[...CSS.highlights.get('harness-citation-comment')][0]"

const boxes = (condition: string) => `((popup, save, pencil, quote) => ${condition})(
  ...[${popup}, ${save}, ${pencil}, ${quote}].map((node) => node?.getBoundingClientRect()),
)`

const atPassage = boxes(
  'Math.abs(popup.top - quote.bottom - 4) < 1 && Math.abs(popup.right - quote.right) < 1',
)

const atPencil = `((popup, pencil) =>
  Math.abs(pencil.top - popup.bottom - 4) < 1 && Math.abs(popup.right - pencil.right) < 1
)(${popup}.getBoundingClientRect(), ${pencil}.getBoundingClientRect())`

const scrollBy = (distance: number) => `void (${timeline}.scrollTop += ${distance})`

test('Cite opens the editor with Save under the pointer and the passage uncovered', async () => {
  const { page, until, press } = await openThread()

  await press('Shift')

  await page.evaluate(selectText(lastReply, 'quick brown fox'))

  await until(`${cite} !== undefined`)

  const at = await page.evaluate<{ readonly x: number; readonly y: number }>(
    `(({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 }))(${cite}.getBoundingClientRect())`,
  )

  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
  }

  await until(`document.activeElement === ${comment}`)

  await until(
    boxes(
      `Math.abs(save.left + save.width / 2 - ${at.x}) < 1 && Math.abs(save.top + save.height / 2 - ${at.y}) < 1`,
    ),
  )

  await until(
    boxes(
      'popup.right <= quote.left || popup.left >= quote.right || popup.bottom <= quote.top || popup.top >= quote.bottom',
    ),
  )
})

test('the editor follows its passage, waits at the chip while the passage is away, and returns', async () => {
  const { page, until, type, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await until(atPassage)

  await type('half a thought')

  await page.evaluate(scrollBy(-40))

  await until(atPassage)

  await page.evaluate(scrollBy(-900))

  await until(atPencil)

  await page.evaluate(scrollBy(900))

  await until(atPassage)

  expect(await page.evaluate(`${comment}.value + ${chips}.join()`)).toBe(
    'half a thoughtquick brown fox',
  )
})

test('the editor moves to the chip when the composer covers the passage', async () => {
  const { page, until, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await until(atPassage)

  await page.evaluate(
    `void (${timeline}.scrollTop -= document.querySelector('main > .composer-area').getBoundingClientRect().top + 20 - ${quote}.getBoundingClientRect().top)`,
  )

  await until(atPencil)
})

test('a passage that unmounts mid-typing leaves the draft open, unsaved and at the chip', async () => {
  const { page, until, type, click, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await type("if it's a good bug rep")

  await page.evaluate(
    `void (window.removed = ${lastReply}, window.home = removed.parentElement, removed.remove())`,
  )

  await until(atPencil)

  expect(await page.evaluate(`${comment}.value + '|' + ${chips}.join()`)).toBe(
    "if it's a good bug rep|quick brown fox",
  )

  await page.evaluate('void home.append(removed)')

  await until("CSS.highlights.has('harness-citation-comment')")

  await until(atPencil)

  await type('ort')

  await click('Save')

  await until(`${comment} === null && ${chips}.join() === "if it's a good bug report"`)
})

test('the pencil of a chip opens the editor above the chip and marks the passage', async () => {
  const { page, until, press, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await press('Enter')

  await until(`${comment} === null`)

  await page.evaluate(`${pencil}.click()`)

  await until(`document.activeElement === ${comment}`)

  await until(atPencil)

  expect(await page.evaluate(`String(${quote})`)).toBe('quick brown fox')
})

test('Alt+Enter, Ctrl+Alt+Enter and a held Enter do not save the comment', async () => {
  const { page, until, press, type, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await type('draft')

  await press('Enter', 1)

  await press('Enter', 3)

  const held = await page.evaluate(
    `${comment}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))`,
  )

  expect([held, await page.evaluate(`${comment}?.value.trim()`)]).toEqual([false, 'draft'])

  await press('Enter')

  await until(`${comment} === null && ${chips}.join() === 'draft'`)
})

test('the discard question ignores a held Escape and gives the caret back where it was', async () => {
  const { page, until, press, type, click, citeText } = await openThread()

  const asking = "document.activeElement.textContent === 'Keep editing'"

  const escape = (options: string) =>
    page.evaluate(
      `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ${options} }))`,
    )

  await citeText(lastReply, 'quick brown fox')

  await escape('repeat: true')

  await escape('shiftKey: true')

  await type('Check the second source')

  await page.evaluate(`${comment}.setSelectionRange(2, 8)`)

  await press('Escape')

  await until(asking)

  await escape('repeat: true')

  expect(await page.evaluate(asking)).toBe(true)

  await press('Escape')

  await until(`document.activeElement === ${comment}`)

  expect(await page.evaluate(`[${comment}.selectionStart, ${comment}.selectionEnd].join()`)).toBe(
    '2,8',
  )

  await click('Cancel')

  await click('Discard')

  await until(`${comment} === null && ${field}.hasAttribute('data-empty')`)
})
