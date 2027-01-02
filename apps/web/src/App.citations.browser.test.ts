import { expect, test } from 'bun:test'

import {
  chips,
  citationThread,
  cite,
  comment,
  field,
  lastReply,
  named,
  requests,
  selectText,
  submissions,
} from './citations.test-utils.ts'

const openThread = citationThread()

test('two citations land at the last caret, keep their comments and are sent with the message', async () => {
  const { page, until, press, type, citeText } = await openThread()

  await type('Compare these')

  await page.evaluate(
    'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  )

  await page.evaluate(`new Promise((resolve) => {
    document.addEventListener('selectionchange', () => resolve(true), { once: true })
    getSelection().collapse(${field}.firstChild, 'Compare '.length)
  })`)

  await citeText(lastReply, 'Half to even')

  await type('is this right?')

  await press('Enter')

  await until(`${comment} === null && document.activeElement === ${field}`)

  expect(await page.evaluate(`${field}.textContent.replaceAll('\\u200b', '')`)).toBe(
    'Compare is this right? these',
  )

  await page.evaluate(selectText(lastReply, 'quick brown fox'))

  await until(`${cite} !== undefined`)

  await press('Ç', 9, 'KeyC')

  await until(`document.activeElement === ${comment}`)

  expect(await page.evaluate(`JSON.stringify(${chips})`)).toBe(
    JSON.stringify(['is this right?', 'quick brown fox']),
  )

  await press('Enter', 4)

  await until(`(${requests})?.includes('Submit')`)

  const [sent] = await submissions(page)

  expect(sent?.text).toBe('Compare is this right? quick brown fox these')

  expect(sent?.citations).toMatchObject([
    { thread: 'parent', reply: 404, text: 'Half to even', comment: 'is this right?' },
    {
      thread: 'parent',
      reply: 404,
      text: 'quick brown fox',
      prefix: 'Half to even avoids a bias. The ',
    },
  ])
})

test('Escape asks before it discards a comment, and a discarded citation leaves the draft as it was', async () => {
  const { page, until, press, click, type, citeText } = await openThread()

  await type('Before')

  await citeText(lastReply, 'quick brown fox')

  await type('half a thought')

  await press('Escape')

  await until("document.activeElement.textContent === 'Keep editing'")

  await press('Escape')

  await until(`document.activeElement === ${comment} && ${comment}.value === 'half a thought'`)

  await press('Escape')

  await click('Discard')

  await until(`${comment} === null && ${field}.textContent === 'Before'`)

  expect(await page.evaluate(chips)).toEqual([])
})

test('undo, redo, cut and paste keep a citation and its comment', async () => {
  const { page, until, press, type, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await type('note')

  await press('Enter')

  await until(`${comment} === null && ${chips}[0] === 'note'`)

  const clipboard = `(type) => {
    const clipboardData = window.copied ??= new DataTransfer()
    ${field}.dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }))
  }`

  await page.evaluate(`getSelection().selectAllChildren(${field})`)

  await page.evaluate(`(${clipboard})('cut')`)

  await until(`${field}.hasAttribute('data-empty')`)

  expect(await page.evaluate("window.copied.getData('text/plain').trim()")).toBe(
    'quick brown fox\nComment: note',
  )

  await page.evaluate(`(${clipboard})('paste')`)

  await page.evaluate(`(${clipboard})('paste')`)

  await until(`${chips}.join() === 'note,note'`)

  await press('z', 4)

  await until(`${chips}.join() === 'note'`)

  await press('z', 12)

  await until(`${chips}.join() === 'note,note'`)
})

test('a sent citation mounts its reply, scrolls to it and highlights the passage', async () => {
  const { page, until } = await openThread()

  const source = 'document.querySelector(\'.message-assistant[data-entry="204"] > .markdown\')'

  await until("document.querySelectorAll('button.citation-card').length === 2")

  expect(await page.evaluate(`${source} === null`)).toBe(true)

  await page.evaluate(
    "((card) => { card.focus(); card.click() })(document.querySelector('button.citation-card'))",
  )

  await until(`${source}?.hasAttribute('data-citation-highlighted')`)

  expect(
    await page.evaluate("[...CSS.highlights.get('harness-citation')].map(String).join()"),
  ).toBe('half to even')

  await until(`(({ top, bottom }, view) => top >= view.top && bottom <= view.bottom)(
    [...CSS.highlights.get('harness-citation')][0].getBoundingClientRect(),
    document.querySelector('main > .timeline').getBoundingClientRect(),
  )`)

  await until(`document.activeElement === ${source}`)
})

test('a citation whose reply is gone says so and keeps the quote', async () => {
  const { page, until } = await openThread()

  await until("document.querySelectorAll('button.citation-card').length === 2")

  await page.evaluate("document.querySelectorAll('button.citation-card')[1].click()")

  await until(
    "document.querySelector('.citation-notice')?.textContent.startsWith('The cited response is unavailable')",
  )
})

test('odd selections give the exact text of the reply', async () => {
  const { page, until, press, type } = await openThread()

  const source = 'document.querySelector(\'.message-assistant[data-entry="204"] > .markdown\')'

  await until("document.querySelectorAll('button.citation-card').length === 2")

  await page.evaluate("document.querySelector('button.citation-card').click()")

  await until(`${source}?.hasAttribute('data-citation-highlighted')`)

  const selections = [
    "const [first] = root.querySelectorAll('p'); getSelection().setBaseAndExtent(first, 0, first.nextElementSibling, 0)",
    "getSelection().selectAllChildren(root.querySelector('pre code'))",
    "const cells = root.querySelectorAll('td'); getSelection().setBaseAndExtent(cells[0], 0, cells[3], 1)",
    "const math = root.querySelector('.math-formula'); getSelection().selectAllChildren(math.parentElement)",
  ]

  for (const [index, select] of selections.entries()) {
    await press('Shift')

    await page.evaluate(`((root) => { ${select} })(${source})`)

    await until(`${cite} !== undefined`)

    await page.evaluate(`${cite}.click()`)

    await until(`document.activeElement === ${comment}`)

    await type(`note ${index}`)

    await press('Enter')

    await until(`${comment} === null && ${chips}.length === ${index + 1}`)
  }

  await press('Enter')

  await until(`(${requests})?.includes('Submit')`)

  const [sent] = await submissions(page)

  expect(sent?.citations.map((citation) => citation.text)).toEqual([
    'Totals round half to even, as the ledger expects.',
    'const total = round(sum)\nconst tax = round(total * rate)',
    '2.5\n2\n3.5\n4',
    'The rate is $r = 0.2$ here.',
  ])
})

test('a citation in a side chat leads to the passage in its parent', async () => {
  const { page, until, click } = await openThread()

  await click('Open the environment panel')

  await click('Side chats')

  await click('Why half to even?')

  await until("document.querySelector('.side-chat button.citation-card') !== null")

  await page.evaluate("document.querySelector('.side-chat button.citation-card').click()")

  await until(
    "document.querySelector('main > .timeline .message-assistant[data-entry=\"204\"] > .markdown')?.hasAttribute('data-citation-highlighted')",
  )
})

test('a selection above the limit cannot be cited until it is shorter', async () => {
  const { page, until, press } = await openThread()

  const long = named('Selection is too long')
  const paragraph = `${lastReply}.querySelector('p')`

  await page.evaluate(`${paragraph}.textContent = 'x'.repeat(8001)`)

  await press('Shift')

  await page.evaluate(`getSelection().selectAllChildren(${paragraph})`)

  await until(`${long}?.disabled && ${long}.textContent === 'Shorten selection'`)

  await page.evaluate(
    `getSelection().setBaseAndExtent(${paragraph}.firstChild, 0, ${paragraph}.firstChild, 8000)`,
  )

  await until(`${cite}?.disabled === false`)
})

const openImport = async () => {
  const opened = await openThread()

  await opened.page.evaluate(
    "[...document.querySelectorAll('.sidebar a, .sidebar button')].find((row) => row.textContent.includes('Import customers')).click()",
  )

  await opened.until("document.querySelectorAll('main button.citation-card').length === 2")

  return opened
}

test('a citation of a reply inside a folded run opens the run and highlights the passage', async () => {
  const { page, until } = await openImport()

  const source = 'document.querySelector(\'.message-assistant[data-entry="2"] > .markdown\')'

  expect(await page.evaluate(`${source} === null`)).toBe(true)

  await page.evaluate("document.querySelectorAll('main button.citation-card')[0].click()")

  await until(`${source}?.hasAttribute('data-citation-highlighted')`)

  expect(
    await page.evaluate("[...CSS.highlights.get('harness-citation')].map(String).join()"),
  ).toBe('skips empty rows')
})

test('a citation whose reply says something else now goes to the reply and says so', async () => {
  const { page, until } = await openImport()

  await page.evaluate(
    "((card) => { card.focus(); card.click() })(document.querySelectorAll('main button.citation-card')[1])",
  )

  await until(
    "document.querySelector('.citation-notice')?.textContent === 'The quoted text has changed. The saved quote is unchanged.'",
  )

  await until(
    'document.activeElement === document.querySelector(\'.message-assistant[data-entry="3"] > .markdown\')',
  )
})

test('a failed send keeps the citation, and the retry sends the same quote and comment', async () => {
  const { page, until, press, click, type, citeText } = await openThread()

  await citeText(lastReply, 'quick brown fox')

  await type('why?')

  await press('Enter')

  await until(`${comment} === null`)

  await page.evaluate("document.dispatchEvent(new Event('refuse'))")

  await press('Enter')

  await until("document.querySelector('main').textContent.includes('Could not confirm the send')")

  expect(await page.evaluate(`${chips}.join()`)).toBe('why?')

  await page.evaluate(`${named('Edit citation comment')}.click()`)

  await until(`${comment}?.value === 'why?'`)

  await press('Escape')

  await until(`${comment} === null && document.activeElement === ${field}`)

  await page.evaluate("document.dispatchEvent(new Event('accept'))")

  await click('Retry pending message')

  await until(`${field}.hasAttribute('data-empty')`)

  const [failed, retried, ...rest] = await submissions(page)

  expect(rest).toEqual([])

  expect(retried).toEqual(failed)

  expect(retried?.citations).toMatchObject([{ text: 'quick brown fox', comment: 'why?' }])
})

test('an older server that refuses a cited side chat keeps its draft and asks for an update', async () => {
  const { page, until, press, click } = await openThread()

  const side = 'document.querySelector(\'message-field[aria-label="Side chat message"]\')'

  await page.evaluate("document.dispatchEvent(new Event('refuse'))")

  await page.evaluate(selectText(lastReply, 'quick brown fox'))

  await click('Ask in side chat')

  await until(`document.activeElement === ${side}`)

  await press('Enter')

  await until(
    "document.querySelector('.side-chat').textContent.includes('The Harness server is older than this page')",
  )

  expect(
    await page.evaluate(
      `[...${side}.querySelectorAll('[data-reference]')].map((chip) => chip.textContent).join()`,
    ),
  ).toBe('quick brown fox')
})
