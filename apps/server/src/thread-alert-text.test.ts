import { expect, test } from 'bun:test'

import { threadAlertText } from './thread-alert-text.ts'

test('omits code blocks, link destinations and controls while keeping the first useful line', () => {
  const response = [
    '    private code',
    '',
    '<https://private.test>',
    '',
    '## **Fixed**\t[login](file:///private) \u202e\u001b[32mnow\u001b[0m',
    'Not the first line',
  ].join('\n')

  expect(threadAlertText('Done', response)).toBe('Fixed login now')
  expect(threadAlertText('Done', '~~~\nprivate\n~~~\n\n\0')).toBeNull()

  expect(threadAlertText('Waiting', 'Which\n **account** <a href="/private">type</a>?')).toBe(
    'Which account type?',
  )
})

test('includes the ellipsis in the limit without splitting a joined emoji', () => {
  const prefix = 'a'.repeat(158) + '👩🏿‍💻'

  expect(threadAlertText('Waiting', prefix + 'a')).toBe(prefix + 'a')
  expect(threadAlertText('Done', prefix + 'ab')).toBe(prefix + '…')
})

test('keeps inline code that looks like a tag while dropping real inline tags', () => {
  expect(threadAlertText('Done', 'Renamed `<Button>` to <b>`<Link>`</b>.')).toBe(
    'Renamed <Button> to <Link>.',
  )

  expect(threadAlertText('Waiting', 'Keep `<Suspense>`, or <a\nhref="/private">drop</a> it?')).toBe(
    'Keep <Suspense>, or drop it?',
  )

  expect(threadAlertText('Done', '`<Button>`')).toBe('<Button>')
})

test('keeps invisible joiners inside words and flags, and skips a line with nothing visible', () => {
  const scotland = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}'
  const persian = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'
  const text = `co\u00adoperate ${persian} ${scotland} safe\u202etxt`

  expect(threadAlertText('Waiting', text)).toBe(`co\u00adoperate ${persian} ${scotland} safetxt`)

  expect(threadAlertText('Done', '\u200b'.repeat(200) + 'Ready')).toBe('Ready')
  expect(threadAlertText('Done', '\u200b\n\nReady')).toBe('Ready')
  expect(threadAlertText('Waiting', '\u200b')).toBeNull()
})

test('drops an address up to a direction control or a zero-width space', () => {
  expect(threadAlertText('Waiting', 'Ask 1\u202emailto:ana@private.test')).toBe('Ask 1')

  expect(threadAlertText('Waiting', 'See https://private.test/\u200etoken')).toBe('See')

  expect(threadAlertText('Waiting', '`https://private.test\u200bthen retry`')).toBe('then retry')
})

test('drops the delimiters of a figure but keeps ordinary text with colons', () => {
  expect(threadAlertText('Done', ':::Flow{label="Today"}\n- Build -> Test\n:::')).toBe(
    'Build -> Test',
  )

  expect(threadAlertText('Done', '::Status: build passed')).toBe('::Status: build passed')
})
