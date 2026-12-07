import { expect, test } from 'bun:test'

import { Option } from 'effect'

import { outlinePatch } from './patch-outline.ts'

const patch = (...lines: ReadonlyArray<string>) =>
  ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')

const update = [
  '*** Update File: src/invoices.ts',
  '@@',
  ' const tax = 2',
  '-round(line)',
  '+round(total)',
]

test('outlines the distinct files and changed lines of a patch', () => {
  const outline = outlinePatch(
    patch(...update, '+log(total)', ...update, '*** Add File: docs/rounding.md', '+Round once.'),
  )

  expect(Option.getOrThrow(outline)).toEqual({
    paths: ['src/invoices.ts', 'docs/rounding.md'],
    lines: { added: 4, removed: 2 },
  })
})

test('outlines a patch with CRLF line ends and names the destination of a move', () => {
  const outline = outlinePatch(
    patch(
      '*** Update File: src/old.ts',
      '*** Move to: src/new.ts',
      '@@',
      '-old',
      '+new',
    ).replaceAll('\n', '\r\n'),
  )

  expect(Option.getOrThrow(outline)).toEqual({
    paths: ['src/new.ts'],
    lines: { added: 1, removed: 1 },
  })
})

test('leaves out the line counts of a patch that deletes a file', () => {
  const outline = outlinePatch(patch('*** Delete File: src/legacy.ts', ...update))

  expect(Option.getOrThrow(outline)).toEqual({
    paths: ['src/legacy.ts', 'src/invoices.ts'],
    lines: undefined,
  })
})

test('outlines nothing for text that the patch parser rejects', () => {
  expect(Option.isNone(outlinePatch('*** Update File: src/invoices.ts'))).toBe(true)
})
