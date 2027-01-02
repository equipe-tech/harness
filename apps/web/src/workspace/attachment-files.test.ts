import { expect, test } from 'bun:test'

import { attachmentSize, isImageFile, namesOnly, typedImageFile } from './attachment-files.ts'

const file = (name: string, type: string) => new File(['bytes'], name, { type })

test.each([
  ['photo.jpg', 'image/jpeg', 'image/jpeg'],
  ['photo.jpg', 'image/jpg', 'image/jpeg'],
  ['Photo.jfif', 'application/octet-stream', 'image/jpeg'],
  ['screenshot.PNG', 'binary/octet-stream', 'image/png'],
  ['photo.webp', '', 'image/webp'],
])('sends %s with type %p as an image', (name, type, expected) => {
  expect(isImageFile(file(name, type))).toBe(true)
  expect(typedImageFile(file(name, type)).type).toBe(expected)
})

test.each([
  ['diagram.svg', 'image/svg+xml'],
  ['scan.tiff', 'image/tiff'],
  ['photo.heic', ''],
  ['report.pdf', 'application/pdf'],
  ['notes.png', 'text/plain'],
  ['png', ''],
])('sends %s with type %p as a file', (name, type) => {
  const original = file(name, type)

  expect(isImageFile(original)).toBe(false)
  expect(typedImageFile(original)).toBe(original)
})

test('a clipboard text that only names the copied files is not text to paste', () => {
  const files = [{ name: 'a.pdf' }, { name: 'b c.txt' }]

  expect(namesOnly('a.pdf\r\nb c.txt', files)).toBe(true)
  expect(namesOnly('a.pdf and more', files)).toBe(false)
  expect(namesOnly('\r\n', files)).toBe(false)
  expect(namesOnly('a.pdf', [])).toBe(false)
})

test('shows attachment sizes in the unit that reads best', () => {
  expect([0, 1023, 1536, 20 * 1024, 20 * 1024 * 1024].map(attachmentSize)).toEqual([
    '0 B',
    '1023 B',
    '1.5 KB',
    '20 KB',
    '20 MB',
  ])
})
