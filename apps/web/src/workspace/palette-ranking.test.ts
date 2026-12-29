import { expect, test } from 'bun:test'

import { foldedText, rankedGroups } from './palette-ranking.ts'

const entry = (title: string, detail = '') => ({ title, text: foldedText(title, detail) })

const groups = [
  {
    name: 'Threads',
    entries: [
      entry('Unarchive old notes'),
      entry('Search the archive', 'harness Release'),
      entry('Archive'),
      entry('Archive policy'),
      entry('Relatório de Ação', 'harness'),
      entry('Rename the archive index'),
    ],
  },
  { name: 'Commands', entries: [entry('New chat'), entry('Archive thread')] },
]

const ranked = (query: string) =>
  rankedGroups(groups, query).map(({ name, entries }) => [name, entries.map(({ title }) => title)])

test('orders rows by match quality and keeps the given recency between equal matches', () => {
  expect(ranked('archive')).toEqual([
    [
      'Threads',
      [
        'Archive',
        'Archive policy',
        'Search the archive',
        'Rename the archive index',
        'Unarchive old notes',
      ],
    ],
    ['Commands', ['Archive thread']],
  ])
})

test('puts the group with the best match first', () => {
  expect(ranked('archive t')).toEqual([
    ['Commands', ['Archive thread']],
    ['Threads', ['Search the archive', 'Rename the archive index', 'Unarchive old notes']],
  ])
})

test('matches every word in any order across the title, project and group without case or accents', () => {
  expect(ranked('ACAO harness relatorio')).toEqual([['Threads', ['Relatório de Ação']]])
  expect(ranked('release search')).toEqual([['Threads', ['Search the archive']]])
  expect(ranked('release missing')).toEqual([])
})
