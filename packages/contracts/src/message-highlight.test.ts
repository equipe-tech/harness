import { expect, test } from 'bun:test'

import { highlightedParts, messageHighlights } from './message-highlight.ts'

const marked = (text: string, query: string) =>
  highlightedParts(text, messageHighlights(text, query)).flatMap((part) =>
    part.highlighted ? [part.text] : [],
  )

test.each([
  ['Le Café résumé ci', 'CAFE resume ci', ['Café', 'résumé']],
  ['שלוםעולם', 'שלום עולם', ['שלוםעולם']],
  ['Le Cafe\u0301 ouvert', 'cafe', ['Cafe\u0301']],
  ['Cafe\u0301Tools', 'tools', ['Tools']],
  ['किताबें पढ़ो', 'किताबे', ['किताबें']],
  ['saved drafts, fts on', 'fts', ['fts']],
  ['the files: missing osprey\n files', '"missing osprey files"', ['missing osprey\n files']],
  ['see 7cafe52bb8', 'cafe', []],
])('marks the searched words of %j for %j', (text, query, expected) => {
  expect(marked(text, query)).toEqual(expected)
})
