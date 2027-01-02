import { expect, test } from 'bun:test'

import { citationSelector, findCitedText, rawOffset } from './citation-selector.ts'

const select = (text: string, quote: string, from = 0) => {
  const start = text.indexOf(quote, from)
  const selector = citationSelector(text, start, start + quote.length)

  if (selector === null) {
    throw new Error(`No selector for ${quote}`)
  }

  return selector
}

test('the quote keeps its exact whitespace while its offsets use folded whitespace', () => {
  const text = 'First\n\n  line\tone  two'

  expect(citationSelector(text, 5, text.length)).toEqual({
    text: '\n\n  line\tone  two',
    start: 5,
    end: 18,
    prefix: 'First',
    suffix: '',
  })

  expect(citationSelector(text, 5, 8)).toBeNull()
})

test('the context never cuts a surrogate pair', () => {
  const text = `🚀${'a'.repeat(31)}quote${'b'.repeat(31)}🚀`

  expect(select(text, 'quote')).toMatchObject({ prefix: 'a'.repeat(31), suffix: 'b'.repeat(31) })
})

test('a unique quote is found after text before it moved its offsets', () => {
  const selector = select('Alpha beta gamma.', 'beta')

  expect(findCitedText('New intro. Alpha beta gamma.', selector)).toEqual({ start: 17, end: 21 })
})

test('both context sides decide between repeated quotes', () => {
  const text = 'left same right. left same other. more same right.'

  expect(findCitedText(text, select(text, 'same'))).toEqual({ start: 5, end: 9 })
})

test('repeated quotes without context are never guessed, even at the saved position', () => {
  const selector = { text: 'same', start: 0, end: 4, prefix: '', suffix: '' }

  expect(findCitedText('same same', selector)).toBeNull()
})

test('code is found after its indentation and line endings changed', () => {
  const selector = select('run:\n  if (ok) {\n    go()\n  }', 'if (ok) {\n    go()')
  const changed = 'run:\r\n\tif (ok) {\r\n\t\tgo()\r\n\t}'
  const found = findCitedText(changed, selector)

  expect(
    found && changed.slice(rawOffset(changed, found.start), rawOffset(changed, found.end)),
  ).toBe('if (ok) {\r\n\t\tgo()')
})
