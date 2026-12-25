import { expect, test } from 'bun:test'

import { clippedText } from './clipped-text.ts'

test('drops an emoji that the limit would cut in half and keeps one that fits', () => {
  expect(clippedText('Ship it 🚀 today', 10)).toBe('Ship it…')
  expect(clippedText('Ship it 🚀 today', 11)).toBe('Ship it 🚀…')
  expect(clippedText('Ship it 🚀', 10)).toBe('Ship it 🚀')
})
