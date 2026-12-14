import { expect, test } from 'bun:test'

import { mathParts } from './message-math.ts'

test('separates inline and multiline formulas without losing their original delimiters', () => {
  expect(mathParts('A $x_i$ and $$\n  x^2 + y^2\n$$.')).toEqual([
    'A ',
    { tex: 'x_i', display: false, source: '$x_i$' },
    ' and ',
    { tex: 'x^2 + y^2', display: true, source: '$$\n  x^2 + y^2\n$$' },
    '.',
  ])

  expect(mathParts(String.raw`\(2x+1\)\[\frac{1}{2}\]`)).toEqual([
    { tex: '2x+1', display: false, source: String.raw`\(2x+1\)` },
    { tex: String.raw`\frac{1}{2}`, display: true, source: String.raw`\[\frac{1}{2}\]` },
  ])
})

test('keeps math markers literal in code and link destinations but not in adjacent prose', () => {
  const literals = [
    '~~~md\n$fenced$\n~~~',
    '    $indented$',
    '`$inline$` Pay $5 [docs](./$file$) https://example.org/$path$',
  ].join('\n\n')

  expect(mathParts(literals + ' $x[y](z)$')).toEqual([
    literals + ' ',
    { tex: 'x[y](z)', display: false, source: '$x[y](z)$' },
  ])
})

test('ignores escaped markers and keeps escaped dollars inside a formula', () => {
  expect(mathParts(String.raw`\$x\$ \\(y\\) \\$a + \$5$`)).toEqual([
    String.raw`\$x\$ \\(y\\) \\`,
    { tex: String.raw`a + \$5`, display: false, source: String.raw`$a + \$5$` },
  ])
})

test('leaves prices alone without consuming the next inline expression', () => {
  expect(mathParts('Pay $5.25-$10 or $.50-$.75 and solve $2x = 4$.')).toEqual([
    'Pay $5.25-$10 or $.50-$.75 and solve ',
    { tex: '2x = 4', display: false, source: '$2x = 4$' },
    '.',
  ])
})

test.each(['$a\nb$', '$ x $', '$$  $$', '$$x$', '$x$$', String.raw`\[a\)`, '$x + 1'])(
  'leaves incomplete or empty input as text: %s',
  (source) => {
    expect(mathParts(source)).toEqual([source])
  },
)
