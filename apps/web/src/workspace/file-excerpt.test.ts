import { expect, test } from 'bun:test'

import { clampedExcerpt, fileExcerpt, holdsExcerpt, selectedLines } from './file-excerpt.ts'

const source = [
  "import { defineConfig } from 'vite';",
  'export default defineConfig({',
  "  base: '/',",
  '});',
].join('\n')

test('part of a line cites the whole line', () => {
  const start = source.indexOf('base')
  const lines = selectedLines(source, start, start + 4)

  expect(lines).toEqual({ startLine: 3, endLine: 3 })
  expect(lines && fileExcerpt('a.ts', source, lines).text).toBe("  base: '/',")
})

test('a selection that ends at the start of a line leaves that line out', () => {
  const second = source.indexOf('export')
  const third = source.indexOf('  base')

  expect(selectedLines(source, second, third)).toEqual({ startLine: 2, endLine: 2 })
  expect(selectedLines(source, second, third + 1)).toEqual({ startLine: 2, endLine: 3 })
  expect(selectedLines(source, second, second)).toBeNull()
})

test('a selected blank line is cited as that line', () => {
  expect(selectedLines('a\n\nb', 2, 3)).toEqual({ startLine: 2, endLine: 2 })
  expect(selectedLines('a\n\nb', 1, 2)).toEqual({ startLine: 1, endLine: 1 })
})

test('a comment of spaces is no comment', () => {
  const lines = { startLine: 2, endLine: 4 }

  expect(fileExcerpt('a.ts', source, lines, '   ')).toEqual({
    path: 'a.ts',
    ...lines,
    text: "export default defineConfig({\n  base: '/',\n});",
  })
})

test('a long excerpt is cut with a mark, within its limit and outside a surrogate pair', () => {
  for (const pad of ['', 'x']) {
    const text = clampedExcerpt(`${pad}${'😀'.repeat(40)}`, 50)

    expect(text.length).toBeLessThanOrEqual(50)
    expect(text.isWellFormed()).toBe(true)
    expect(text).toEndWith('\n… truncated …')
  }
})

test('a file still holds an excerpt only while the cited lines are the same', () => {
  const cited = fileExcerpt('a.ts', source, { startLine: 2, endLine: 3 })
  const long = 'x'.repeat(40_000)

  expect(holdsExcerpt(`${source}\nmore`, cited)).toBe(true)
  expect(holdsExcerpt(`// first\n${source}`, cited)).toBe(false)
  expect(holdsExcerpt('one line', cited)).toBe(false)
  expect(holdsExcerpt(long, fileExcerpt('a.txt', long, { startLine: 1, endLine: 1 }))).toBe(true)
})
