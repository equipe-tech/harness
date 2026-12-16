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
