import { expect, test } from 'bun:test'

import { ditherPixels } from './background-dither.ts'

test('splits a flat gray into two tones along the 8 by 8 Bayer order', () => {
  const gray = new Uint8ClampedArray([
    128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255,
  ])

  expect([...ditherPixels(gray, 2, { strength: 1, contrast: 0.55 })]).toEqual([
    194, 194, 194, 255, 55, 55, 55, 255, 55, 55, 55, 255, 194, 194, 194, 255,
  ])
})

test('keeps one curved tone without contrast and mixes it halfway with the original', () => {
  const gray = new Uint8ClampedArray([128, 128, 128, 255, 128, 128, 128, 255])

  expect([...ditherPixels(gray, 2, { strength: 0.5, contrast: 0 })]).toEqual([
    125, 125, 125, 255, 125, 125, 125, 255,
  ])
})
