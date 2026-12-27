import { expect, test } from 'bun:test'

import { assistantMarkdown, parseStreamingMarkdown } from './assistant-markdown.ts'

const chart = [
  ':::Chart{type="line" label="Export" value="812 ms → 14 ms" unit="ms" goal="200"}',
  '| Day | Export |',
  '| - | -: |',
  '| Monday | 812 |',
  '| Tuesday | 14 |',
  ':::',
].join('\n')

test('reads a chart, a flow with a branch and a page from a reply', () => {
  const { figures } = assistantMarkdown(
    [
      chart,
      ':::Flow',
      '- Request (saved) -> Token -> Reply',
      '- Token -> **Drop (503)**',
      ':::',
      ':::Page{width="9000"}',
      '```html',
      '<p>$5 and $6</p>',
      '```',
      ':::',
    ].join('\n'),
  )

  expect(figures).toEqual([
    {
      _tag: 'Chart',
      heading: { label: 'Export', value: '812 ms → 14 ms' },
      chart: {
        type: 'line',
        unit: 'ms',
        goal: 200,
        labels: ['Monday', 'Tuesday'],
        series: [{ name: 'Export', values: [812, 14] }],
      },
    },
    {
      _tag: 'Flow',
      heading: {},
      rows: [
        {
          start: 0,
          branched: false,
          cells: [
            { label: 'Request', note: 'saved', key: false, repeated: false },
            { label: 'Token', key: false, repeated: false },
            { label: 'Reply', key: false, repeated: false },
          ],
        },
        {
          start: 1,
          branched: true,
          cells: [{ label: 'Drop', note: '503', key: true, repeated: false }],
        },
      ],
    },
    { _tag: 'Page', heading: {}, html: '<p>$5 and $6</p>', width: 1600 },
  ])
})

test.each([
  ['a value that is not a number', '| Monday | fast |', 'Table'],
  ['a single point', '', 'Table'],
  ['a value too large to draw', `| Monday | ${'9'.repeat(309)} |`, 'Table'],
])('keeps the table of a chart with %s', (_name, row, kept) => {
  const rows = [chart.split('\n').slice(0, 4).join('\n'), row, ':::'].filter(Boolean)
  const { document, figures } = assistantMarkdown(rows.join('\n'))

  expect(figures).toEqual([])

  expect(document.blocks.map(({ _tag }) => _tag)).toEqual<ReadonlyArray<string>>([kept])
})

test('never shows an unfinished directive as text while a reply streams', () => {
  const text = `Before.\n\n${chart}\n\nAfter.`

  const shown = Array.from({ length: text.length }, (_, end) =>
    JSON.stringify(parseStreamingMarkdown(text.slice(0, end + 1)).document),
  )

  expect(shown.filter((document) => document.includes('::'))).toEqual([])
})

test('keeps ordinary text that starts with a colon while a reply streams', () => {
  const { document, figures } = parseStreamingMarkdown(`${chart}\n\n: service ready`)

  expect(figures).toHaveLength(1)

  expect(document.blocks.at(-1)).toMatchObject({
    _tag: 'Paragraph',
    content: [{ _tag: 'Text', value: ': service ready' }],
  })
})

test('keeps the list of a flow when a branch does not fit', () => {
  const { document, figures } = assistantMarkdown(
    [':::Flow', '- A -> B -> C -> D -> E -> F', '- F -> G -> H', ':::'].join('\n'),
  )

  expect(figures).toEqual([])
  expect(document.blocks).toMatchObject([{ _tag: 'List' }])
})
