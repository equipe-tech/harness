import { expect, test } from 'bun:test'

import { basePrompt } from '@harness/thread-runtime/base-prompt'

import { assistantMarkdown } from '../../web/src/workspace/assistant-markdown.ts'

test('teaches figures that the app can draw', () => {
  expect(assistantMarkdown(basePrompt).figures).toMatchObject([
    {
      _tag: 'Chart',
      heading: { label: 'Export time', value: '812 ms to 14 ms' },
      chart: { type: 'line', unit: 'ms', goal: 200, series: [{ values: [812, 14] }] },
    },
    {
      _tag: 'Flow',
      heading: { label: 'Today' },
      rows: [
        { start: 0, branched: false },
        { start: 1, branched: true, cells: [{ label: 'Drop', note: '503', key: true }, {}] },
      ],
    },
    { _tag: 'Page', heading: { label: 'Setting row' }, width: null },
  ])
})
