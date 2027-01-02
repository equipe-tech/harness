import { expect } from 'bun:test'

import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { serveBrowserFixture, waitFor } from './browser.test-utils.ts'

export const field = 'document.querySelector(\'message-field[aria-label="Message draft"]\')'
export const comment = "document.querySelector('.citation-comment-field')"
export const chips = `[...${field}.querySelectorAll('[data-reference]')].map((chip) => chip.textContent)`

export const named = (label: string) =>
  `[...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent).startsWith('${label}'))`

export const cite = named('Cite selection')

export const lastReply =
  "[...document.querySelectorAll('main > .timeline .message-assistant')].at(-1)"

export const selectText = (root: string, text: string) => `(() => {
  const walker = document.createTreeWalker(${root}, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node && !node.data.includes('${text}')) node = walker.nextNode()
  const start = node.data.indexOf('${text}')
  getSelection().setBaseAndExtent(node, start, node, start + ${text.length})
})()`

export const requests =
  "document.dispatchEvent(new Event('list-requests')) && document.querySelector('#app').dataset.requests"

const decodeRequests = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ _tag: Schema.Literal('Submit'), request: SubmitThreadInput })),
  ),
)

export const submissions = async (page: Bun.WebView) =>
  decodeRequests(await page.evaluate(requests)).map(({ request }) => ({
    inputId: request.inputId,
    text: request.text,
    mentions: request.mentions ?? [],
    citations: (request.mentions ?? []).flatMap(({ target }) =>
      target._tag === 'Citation' ? [target.citation] : [],
    ),
  }))

export const citationThread = () => {
  const openPage = serveBrowserFixture(import.meta.resolve('./App.citations.browser.fixture.ts'), {
    stylesheets: [
      'tokens',
      'styles',
      'math',
      'lifecycle-views',
      'lifecycle-actions',
      'citations',
      'message-reply',
    ],
  })

  return async ({ width = 1280, height = 800 } = {}) => {
    const page = await openPage({ width, height })

    const until = async (condition: string) =>
      expect([condition, await waitFor(page, condition)]).toEqual([condition, true])

    const press = async (key: string, modifiers = 0, code = key) => {
      const text = key === 'Enter' ? '\r' : key
      const printed = modifiers === 0 && (key.length === 1 || key === 'Enter') ? { text } : {}

      await page.cdp('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code,
        modifiers,
        ...printed,
      })

      await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers })
    }

    const click = async (label: string) => {
      await until(`${named(label)} !== undefined`)

      await page.evaluate(`${named(label)}.click()`)
    }

    const type = (text: string) => page.cdp('Input.insertText', { text })

    await until(`${field} !== null && ${lastReply} !== undefined`)

    await page.evaluate(`${field}.focus()`)

    const citeText = async (root: string, text: string) => {
      await press('Shift')

      await page.evaluate(selectText(root, text))

      await until(`${cite} !== undefined`)

      await page.evaluate(`${cite}.click()`)

      await until(`document.activeElement === ${comment}`)
    }

    return { page, until, press, click, type, citeText }
  }
}
