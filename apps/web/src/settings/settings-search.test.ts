import { expect, test } from 'bun:test'

import { searchSettings } from './settings-search.ts'

const live = { hidden: [], preview: false }

const titles = (query: string, scope: Parameters<typeof searchSettings>[1] = live) =>
  searchSettings(query, scope).map(({ area, title }) => [area, title])

test('finds a setting by a synonym and by words in any order', () => {
  expect(titles('MUTE ')[0]).toEqual(['Notifications', 'Completion sound'])

  expect(titles('mode dark')).toEqual([['Appearance', 'Theme']])

  expect(titles('keyboard escape')).toEqual([['Chat', 'Esc stops the running agent']])

  expect(titles('  ')).toEqual([])
})

test('lists the page named like the query before the settings that only mention it', () => {
  expect(titles('chat').slice(0, 2)).toEqual([
    ['Chat', 'Chat'],
    ['Chat', 'Chat width'],
  ])
})

test('leaves out pages that the menu hides', () => {
  expect(titles('release notes')).toEqual([['Updates', 'Updates']])

  expect(titles('release notes', { ...live, hidden: ['Updates'] })).toEqual([])
})

test('leaves out the settings that a preview does not show but keeps their page', () => {
  expect(titles('worktrees', { ...live, preview: true })).toEqual([
    ['Worktrees', 'Worktrees'],
    ['Worktrees', 'New worktree'],
    ['Worktrees', 'Start from remote'],
  ])

  expect(titles('background service', { ...live, preview: true })).toEqual([])
})
