import { expect, test } from 'bun:test'

import { detectImageMediaType } from './input-attachment.ts'

test.each([
  [[137, 80, 78, 71, 13, 10, 26, 10], 'image/png'],
  [[255, 216, 255], 'image/jpeg'],
  [[71, 73, 70, 56, 55, 97], 'image/gif'],
  [[71, 73, 70, 56, 57, 97], 'image/gif'],
  [[82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80], 'image/webp'],
  [[71, 73, 70, 56, 54, 97], undefined],
] as const)('identifies image format from signature %j', (signature, format) => {
  expect(detectImageMediaType(Uint8Array.from(signature))).toBe(format)
})
