import { expect, test } from 'bun:test'

import { destination, pairingUrl, previewFrame, serviceAction } from './navigation.ts'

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

test('opens same-origin composer links in the browser without relaxing web link validation', () => {
  const origin = 'http://127.0.0.1:9411'

  expect(destination(origin, `${origin}/?thread=b`, 'harness-composer')).toBe('Browser')
  expect(destination(origin, `${origin}/?thread=b`, '_blank')).toBe('Workspace')
  expect(destination(origin, 'http://user@127.0.0.1:9411/', 'harness-composer')).toBe('Blocked')
  expect(destination(origin, 'file:///tmp/note', 'harness-composer')).toBe('Blocked')
})

test('limits preview frames to inline documents and blobs of the paired workspace', () => {
  const origin = 'http://127.0.0.1:9411'

  expect(previewFrame(origin, 'about:srcdoc')).toBe(true)
  expect(previewFrame(origin, 'blob:http://127.0.0.1:9411/id')).toBe(true)
  expect(previewFrame(origin, 'blob:http://127.0.0.1:9412/id')).toBe(false)
  expect(previewFrame(origin, 'http://127.0.0.1:9411/')).toBe(false)
  expect(previewFrame(origin, 'http://127.0.0.1:9411/visual-page')).toBe(true)
  expect(previewFrame(origin, 'http://127.0.0.1:9411/visual-page?data=1')).toBe(false)
  expect(previewFrame(origin, 'http://127.0.0.1:9412/visual-page')).toBe(false)
  expect(previewFrame(origin, 'file:///tmp/example')).toBe(false)
})

test('allows only exact service actions for the current desktop ownership', () => {
  expect(serviceAction('harness-service:install', true)).toBe('install')
  expect(serviceAction('harness-service:install', false)).toBeUndefined()
  expect(serviceAction('harness-service:restart', true)).toBeUndefined()
  expect(serviceAction('harness-service:uninstall', true)).toBeUndefined()
  expect(serviceAction('harness-service:restart', false)).toBe('restart')
  expect(serviceAction('harness-service:uninstall', false)).toBe('uninstall')
  expect(serviceAction('harness-service:install?path=other', true)).toBeUndefined()
  expect(serviceAction('https://example.org/harness-service:restart', false)).toBeUndefined()
})
