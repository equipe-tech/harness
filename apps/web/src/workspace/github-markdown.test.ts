import { expect, test } from 'bun:test'

import { githubMarkdown, githubPreview } from './github-markdown.ts'

const markdown = (text: string) => ({ _tag: 'Markdown' as const, text })

const finding = [
  '**P1** · **Recheck the input**',
  '',
  'The writer drops `<br>` rows.',
  '',
  '<details>',
  '<summary>Prompt to <b>fix</b></summary>',
  '',
  '```',
  '<!-- kept --> </details> [!NOTE]',
  '```',
  '',
  '</details>',
  '',
  '<!-- review:finding id=1 -->',
].join('\n')

test('folds details, drops comments and leaves code as it was written', () => {
  expect(githubMarkdown(finding)).toEqual([
    markdown('**P1** · **Recheck the input**\n\nThe writer drops `<br>` rows.'),
    {
      _tag: 'Details',
      summary: 'Prompt to fix',
      open: false,
      segments: [markdown('```\n<!-- kept --> </details> [!NOTE]\n```')],
    },
  ])
})

test('nests details and closes the ones that the source leaves open', () => {
  const source =
    '<details open><summary>Outer</summary>\n\none\n\n<details>\n\ntwo\n\n</details>\n\nthree'

  expect(githubMarkdown(source)).toEqual([
    {
      _tag: 'Details',
      summary: 'Outer',
      open: true,
      segments: [
        markdown('one'),
        { _tag: 'Details', summary: 'Details', open: false, segments: [markdown('two')] },
        markdown('three'),
      ],
    },
  ])
})

test('turns an HTML table into a Markdown table with its links and line breaks', () => {
  const source =
    '<table><tbody>\n<tr><td><strong>P1</strong></td><td><a href="https://a.test/1">Count a|b</a><br><em>line 4</em></td></tr>\n</tbody></table>'

  expect(githubMarkdown(source)).toEqual([
    markdown('|  |  |\n| --- | --- |\n| **P1** | [Count a\\|b](https://a.test/1)&#10;*line 4* |'),
  ])
})

test('shows the cells around details in an HTML table as text and keeps a nested table', () => {
  const source = [
    '<table>',
    '  <tr>',
    '    <th>Rule</th>',
    '    <td>`<td>`</td>',
    '    <td><details><summary>More</summary><table><tr><td>in</td></tr></table></details></td>',
    '  </tr>',
    '  <tr><td>last</td></tr>',
    '</table>',
    '  <table><tr><td>next</td></tr></table>',
  ].join('\n')

  expect(githubMarkdown(source)).toEqual([
    { _tag: 'Markdown', text: expect.stringMatching(/^Rule\n{2,}`<td>`$/u) },
    {
      _tag: 'Details',
      summary: 'More',
      open: false,
      segments: [markdown('|  |\n| --- |\n| in |')],
    },
    {
      _tag: 'Markdown',
      text: expect.stringMatching(/^last\n{2,}\| {2}\|\n\| --- \|\n\| next \|$/u),
    },
  ])
})

test.each([
  [String.raw`Use \<td> and \<b> here`, String.raw`Use \<td> and \<b> here`],
  [String.raw`Use \\<b>bold</b> here`, String.raw`Use \\**bold** here`],
  [
    String.raw`<table><tr><td>\<td></td></tr></table>`,
    ['|  |', '| --- |', String.raw`| \<td> |`].join('\n'),
  ],
])('keeps a tag as text only when its bracket is escaped: %#', (source, text) => {
  expect(githubMarkdown(source)).toEqual([markdown(text)])
})

test('keeps the size of an uneven HTML table in proportion to its source', () => {
  const source =
    '<table><tr>' + '<td>wide'.repeat(1000) + '</tr>' + '<tr><td>tail'.repeat(1000) + '</table>'

  const [segment, ...rest] = githubMarkdown(source)

  expect(rest).toEqual([])

  const text = segment?._tag === 'Markdown' ? segment.text : ''

  expect(text.match(/wide/gu)).toHaveLength(1000)

  expect(text.match(/tail/gu)).toHaveLength(1000)

  expect(text.length).toBeLessThan(2 * source.length)
})

test.each([
  [finding, 'P1 · Recheck the input'],
  ['> [!NOTE]\n> Track this run.\n\n`tests` Two findings.', 'tests Two findings.'],
  ['> [!NOTE]\n> Track this run.', 'Note Track this run.'],
  ['<!-- only a marker -->', ''],
  ['```ts\n\n  expected()\n```', 'expected()'],
  ['```\ncode\n```\n\nThen prose', 'Then prose'],
  ['Keep Array<string> and a < b', 'Keep Array<string> and a < b'],
])('previews a body in one line: %#', (body, preview) => {
  expect(githubPreview(body)).toBe(preview)
})
