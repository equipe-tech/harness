import { expect, test } from 'bun:test'

import { citationThread, field, lastReply, named, submissions } from './citations.test-utils.ts'
import { parentId } from './side-chats.test-utils.ts'

const openThread = citationThread()

const bar = (root: string) => `document.querySelector('${root} .composer-reply')`
const mainBar = bar('main > .composer-area')
const answer = 'Half to even avoids a bias. The quick brown fox keeps the total exact.'
const label = `${answer.slice(0, 64)}…`

const replyTo = (root: string) =>
  `${root}.querySelector('button[aria-label="Reply to this response"]').click()`

const sentCard = "[...document.querySelectorAll('main > .timeline button.citation-card')].at(-1)"

test('a reply waits above the written text, goes out with it, and cancelling keeps the text', async () => {
  const { page, until, press, type, click } = await openThread()

  await type('Why')

  await page.evaluate(replyTo(lastReply))

  await until(`${mainBar}?.textContent === 'Replying to${label}'`)

  await until(`document.activeElement === ${field}`)

  await click('Cancel reply')

  await until(`${mainBar} === null && document.activeElement === ${field}`)

  await type(' not up?')

  await page.evaluate(replyTo(lastReply))

  await until(`${mainBar} !== null`)

  await press('Enter')

  await until(`${mainBar} === null && ${field}.hasAttribute('data-empty')`)

  const [sent] = await submissions(page)

  expect(sent?.text).toBe(`${label} Why not up?`)

  expect(sent?.mentions).toMatchObject([
    {
      start: 0,
      end: label.length,
      target: {
        _tag: 'Reply',
        response: {
          thread: parentId,
          reply: 404,
          text: answer,
          start: 0,
          end: answer.length,
          prefix: '',
          suffix: '',
        },
      },
    },
  ])
})

test('the opening is the rendered text without its controls, capped at 300 characters', async () => {
  const { page, until, press, type } = await openThread()

  const source = 'document.querySelector(\'.message-assistant[data-entry="204"]\')'

  await page.evaluate(
    "document.querySelectorAll('main > .timeline button.citation-card')[0].click()",
  )

  await until(`${source} !== null`)

  await page.evaluate(replyTo(source))

  await until(`${mainBar}?.textContent.startsWith('Replying toTotals round half to even, as the')`)

  await until(`document.activeElement === ${field}`)

  await type('Ok')

  await press('Enter')

  await until(`${mainBar} === null`)

  const [sent] = await submissions(page)

  const target = sent?.mentions[0]?.target
  const text = target?._tag === 'Reply' ? target.response.text : ''

  expect(text.length).toBeGreaterThan(100)
  expect(text.length).toBeLessThanOrEqual(300)
  expect(text).not.toContain('**')
  expect(text).not.toContain('Copy')
})

test('a failed send keeps the reply, and the retry sends the same input', async () => {
  const { page, until, press, type, click } = await openThread()

  await type('Why?')

  await page.evaluate(replyTo(lastReply))

  await until(`${mainBar} !== null`)

  await page.evaluate("document.dispatchEvent(new Event('refuse'))")

  await press('Enter')

  await until("document.querySelector('main').textContent.includes('Could not confirm the send')")

  expect(await page.evaluate(`${mainBar} !== null`)).toBe(true)

  await page.evaluate("document.dispatchEvent(new Event('accept'))")

  await click('Retry pending message')

  await until(`${mainBar} === null`)

  const [failed, retried, ...rest] = await submissions(page)

  expect(rest).toEqual([])
  expect(retried).toEqual(failed)
})

test.each([{ motion: 'no-preference' }, { motion: 'reduce' }])(
  'a sent reply shows a card that goes to its response inside a folded run: $motion',
  async ({ motion }) => {
    const { page, until } = await openThread()

    await page.cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: motion }],
    })

    await page.evaluate(
      "[...document.querySelectorAll('.sidebar a, .sidebar button')].find((row) => row.textContent.includes('Keep the empty rows')).click()",
    )

    await until(`${sentCard} !== undefined`)

    const bubble = `${sentCard}.closest('.message-user').textContent`
    const source = 'document.querySelector(\'.message-assistant[data-entry="2"] > .markdown\')'

    expect(await page.evaluate(bubble)).toBe('The draft import skips empty rows.Keep them.')

    expect(await page.evaluate(`${source} === null`)).toBe(true)

    await page.evaluate(`${sentCard}.click()`)

    await until(`${source}?.hasAttribute('data-citation-highlighted')`)

    const place = `${source}.getBoundingClientRect()`

    await until(`${place}.top > 48 && ${place}.bottom < innerHeight / 2`)
  },
)

test('a side chat replies to its own responses, apart from the draft of its parent', async () => {
  const { page, until, click } = await openThread()

  await click('Open the environment panel')

  await click('Side chats')

  await click('Why half to even?')

  const reply = "document.querySelector('.side-chat .message-assistant')"

  await until(`${reply} !== null`)

  await page.evaluate(replyTo(reply))

  await until(`${bar('.side-chat')}?.textContent.startsWith('Replying toIt removes the upward')`)

  await until(
    'document.activeElement === document.querySelector(\'message-field[aria-label="Side chat message"]\')',
  )

  expect(await page.evaluate(`${mainBar} === null`)).toBe(true)

  expect(await page.evaluate(`${named('Cancel reply')} !== undefined`)).toBe(true)
})
