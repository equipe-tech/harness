import { expect, test } from 'bun:test'

import { searchSettings } from './settings-search.ts'

const titles = (query: string) => searchSettings(query, []).map(({ area, title }) => [area, title])

test('finds a setting by a synonym and by words in any order', () => {
  expect(titles('MUTE ')[0]).toEqual(['Notifications', 'Completion sound'])

  expect(titles('mode dark')).toEqual([['Appearance', 'Theme']])

  expect(titles('  ')).toEqual([])
})

test('lists the page named like the query before the settings that only mention it', () => {
  expect(titles('chat').slice(0, 2)).toEqual([
    ['Chat', 'Chat'],
    ['Chat', 'Chat width'],
  ])
})

test('leaves out pages that the menu hides', () => {
  expect(searchSettings('release notes', []).map(({ area }) => area)).toEqual(['Updates'])

  expect(searchSettings('release notes', ['Updates'])).toEqual([])
})
