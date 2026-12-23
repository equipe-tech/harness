import { expect, test } from 'bun:test'

import { diffBlocks, firstRows, splitAfter } from './diff-lines.ts'

const patch = [
  '@@ -12,4 +12,5 @@ export const totals',
  ' open',
  '-old one',
  '-old two',
  '+new one',
  '+new two',
  '+new three',
  ' close',
  String.raw`\ No newline at end of file`,
  '@@ -40,1 +41,2 @@',
  ' tail',
  '+--- dashes',
].join('\n')

test('numbers both sides of each hunk and keeps the gap between hunks', () => {
  expect(diffBlocks(patch)).toEqual([
    { _tag: 'Gap', label: 'export const totals', skipped: 11 },
    {
      _tag: 'Context',
      before: [{ number: 12, text: 'open' }],
      after: [{ number: 12, text: 'open' }],
    },
    {
      _tag: 'Change',
      before: [
        { number: 13, text: 'old one' },
        { number: 14, text: 'old two' },
      ],
      after: [
        { number: 13, text: 'new one' },
        { number: 14, text: 'new two' },
        { number: 15, text: 'new three' },
      ],
    },
    {
      _tag: 'Context',
      before: [{ number: 15, text: 'close' }],
      after: [{ number: 16, text: 'close' }],
    },
    { _tag: 'Gap', label: '', skipped: 24 },
    {
      _tag: 'Context',
      before: [{ number: 40, text: 'tail' }],
      after: [{ number: 41, text: 'tail' }],
    },
    { _tag: 'Change', before: [], after: [{ number: 42, text: '--- dashes' }] },
  ])
})

test('opens the comment right after the last selected line and keeps every other line', () => {
  const [above, below] = splitAfter(diffBlocks(patch), 'After', 14)

  expect(above.at(-1)).toEqual({
    _tag: 'Change',
    before: [
      { number: 13, text: 'old one' },
      { number: 14, text: 'old two' },
    ],
    after: [
      { number: 13, text: 'new one' },
      { number: 14, text: 'new two' },
    ],
  })

  expect(below[0]).toEqual({
    _tag: 'Change',
    before: [],
    after: [{ number: 15, text: 'new three' }],
  })

  expect(below).toHaveLength(5)
})

test('bounds the rows of a long file and counts what it leaves out', () => {
  const { shown, omitted } = firstRows(diffBlocks(patch), 3, true)

  expect(shown).toHaveLength(3)

  expect(shown[2]).toEqual({
    _tag: 'Change',
    before: [{ number: 13, text: 'old one' }],
    after: [{ number: 13, text: 'new one' }],
  })

  expect(omitted).toBe(6)
})

test('counts both sides of a change when one column shows them', () => {
  const change = diffBlocks('@@ -1,3 +1,2 @@\n-one\n-two\n-three\n+uno\n+dos')

  expect(firstRows(change, 4, false)).toEqual({
    shown: [
      {
        _tag: 'Change',
        before: [
          { number: 1, text: 'one' },
          { number: 2, text: 'two' },
          { number: 3, text: 'three' },
        ],
        after: [{ number: 1, text: 'uno' }],
      },
    ],
    omitted: 1,
  })
})
