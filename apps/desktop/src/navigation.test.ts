import { expect, test } from 'bun:test'

import { destination, pairingUrl, previewFrame } from './navigation.ts'

test('starts only from a loopback pairing link with the code in the fragment', () => {
  const link = pairingUrl('http://127.0.0.1:43521/pair#token=once')

  expect(link?.origin).toBe('http://127.0.0.1:43521')
  expect(pairingUrl('http://127.0.0.1.example.org:43521/pair#token=once')).toBeUndefined()
  expect(pairingUrl('http://127.0.0.1:43521/pair?token=once')).toBeUndefined()
  expect(pairingUrl('http://127.0.0.1:43521/pair#token=')).toBeUndefined()
  expect(pairingUrl('http://127.0.0.1:43521/#token=once')).toBeUndefined()
})

test('keeps only the paired origin in the window and never hands non-web links to the OS', () => {
  const origin = 'http://127.0.0.1:9411'

  expect(destination(origin, 'http://127.0.0.1:9411/?thread=a')).toBe('Workspace')
  expect(destination(origin, 'http://127.0.0.1:9412/')).toBe('Browser')
  expect(destination(origin, 'https://github.com/')).toBe('Browser')
  expect(destination(origin, 'http://127.0.0.1:9411@example.org/')).toBe('Blocked')
  expect(destination(origin, 'blob:http://127.0.0.1:9411/id')).toBe('Blocked')
  expect(destination(origin, 'file:///tmp/example')).toBe('Blocked')
  expect(destination(origin, 'vscode://file/tmp/example')).toBe('Blocked')
})

test('limits preview frames to inline documents and blobs of the paired workspace', () => {
  const origin = 'http://127.0.0.1:9411'

  expect(previewFrame(origin, 'about:srcdoc')).toBe(true)
  expect(previewFrame(origin, 'blob:http://127.0.0.1:9411/id')).toBe(true)
  expect(previewFrame(origin, 'blob:http://127.0.0.1:9412/id')).toBe(false)
  expect(previewFrame(origin, 'http://127.0.0.1:9411/')).toBe(false)
  expect(previewFrame(origin, 'file:///tmp/example')).toBe(false)
})
