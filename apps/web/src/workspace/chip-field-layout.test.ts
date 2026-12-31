import { expect, test } from 'bun:test'

import { fieldPieces, offsetBeforeChild, offsetInText, pointAt } from './chip-field-layout.ts'

const value = {
  text: 'a.png b.pngc.png',
  mentions: [
    { start: 0, end: 5, target: 'a' },
    { start: 6, end: 11, target: 'b' },
    { start: 11, end: 16, target: 'c' },
  ],
}

const pieces = fieldPieces(value)

test('recognizes short intranet links but leaves incomplete schemes as text', () => {
  const text = 'Try http://x or HTTPS://docs. Ignore http://'

  expect(fieldPieces({ text, mentions: [] }).filter((piece) => piece._tag === 'Link')).toEqual([
    { _tag: 'Link', start: 4, data: 'http://x' },
    { _tag: 'Link', start: 16, data: 'HTTPS://docs' },
  ])
})

test('maps each caret stop to a field point and back', () => {
  const stops = [0, 5, 6, 11, 16]
  const points = stops.map((offset) => pointAt(pieces, offset))

  expect(points).toEqual([
    { _tag: 'InText', piece: 0, offset: 1 },
    { _tag: 'InText', piece: 2, offset: 0 },
    { _tag: 'InText', piece: 2, offset: 1 },
    { _tag: 'InText', piece: 4, offset: 1 },
    { _tag: 'InText', piece: 6, offset: 1 },
  ])

  expect(
    points.map((point) =>
      point._tag === 'InText'
        ? offsetInText(pieces[point.piece]!, point.offset)
        : offsetBeforeChild(pieces, point.child, value.text.length),
    ),
  ).toEqual(stops)
})

test('reads a point inside a chip as the chip edge it is nearest', () => {
  expect(offsetInText(pieces[3]!, 0)).toBe(6)
  expect(offsetInText(pieces[3]!, 1)).toBe(11)
  expect(offsetBeforeChild(pieces, 3, value.text.length)).toBe(6)
  expect(offsetBeforeChild(pieces, pieces.length, value.text.length)).toBe(16)
})
