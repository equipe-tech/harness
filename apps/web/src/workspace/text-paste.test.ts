import { expect, test } from 'bun:test'

import { becomesAttachment, isPasteAsTextShortcut, nextPastedTextName } from './text-paste.ts'

const key = {
  key: 'v',
  code: 'KeyV',
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: true,
}

test('recognizes paste as text on each platform and keyboard layout', () => {
  const control = { ...key, metaKey: false, ctrlKey: true }

  expect(isPasteAsTextShortcut(key, true)).toBe(true)
  expect(isPasteAsTextShortcut({ ...key, key: 'V' }, true)).toBe(true)
  expect(isPasteAsTextShortcut({ ...key, key: 'м' }, true)).toBe(true)
  expect(isPasteAsTextShortcut(control, false)).toBe(true)
  expect(isPasteAsTextShortcut(control, true)).toBe(false)
  expect(isPasteAsTextShortcut(key, false)).toBe(false)
  expect(isPasteAsTextShortcut({ ...key, shiftKey: false }, true)).toBe(false)
  expect(isPasteAsTextShortcut({ ...key, altKey: true }, true)).toBe(false)
  expect(isPasteAsTextShortcut({ ...key, key: 'k' }, true)).toBe(false)
})

const paste = (text: string, more = {}) =>
  becomesAttachment({ text, asText: false, exceedsLimit: false, ...more })

test('attaches a paste from 32 KiB in bytes, or a shorter one that does not fit the message', () => {
  expect(paste('x'.repeat(32_767))).toBe(false)
  expect(paste('x'.repeat(32_768))).toBe(true)
  expect(paste('é'.repeat(16_384))).toBe(true)
  expect(paste('short', { exceedsLimit: true })).toBe(true)
  expect(paste('', { exceedsLimit: true })).toBe(false)
  expect(paste('x'.repeat(32_768), { asText: true, exceedsLimit: true })).toBe(false)
})

test('names pasted text after the attachments that the draft holds now', () => {
  expect(nextPastedTextName([])).toBe('pasted-text.txt')
  expect(nextPastedTextName(['Pasted-Text.txt', 'pasted-text-3.txt'])).toBe('pasted-text-2.txt')
  expect(nextPastedTextName(['pasted-text.txt', 'pasted-text-2.txt'])).toBe('pasted-text-3.txt')
  expect(nextPastedTextName(['pasted-text-2.txt'])).toBe('pasted-text.txt')
})
