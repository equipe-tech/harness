import { expect, test } from 'bun:test'

import { Array } from 'effect'
import { Story } from 'effect/ui/testing'

import { builtInThemes } from '../theme-colors.ts'
import { parseThemeFile } from '../theme-file.ts'
import { ThemeEditor, ThemeEditorMessage as Message } from './ThemeEditor.ts'

const seed = { ...Array.getUnsafe(builtInThemes, 0), name: 'Pine' }

test('keeps independent advanced colors through generation and saves both variants together', () => {
  const story = Story.start(ThemeEditor, { seed, mode: 'light', taken: [] })

  story
    .send(Message.PickedEditing({ editing: 'advanced' }))
    .send(Message.EditedColor({ mode: 'light', role: 'accent', value: '#ffffff' }))
    .send(Message.PickedMode({ mode: 'dark' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'keyword', value: '#fca200' }))
    .send(Message.PickedEditing({ editing: 'simple' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'accent', value: '#ffffff' }))
    .send(Message.RequestedSave())

  expect(story.current.emitted).toMatchObject([
    {
      _tag: 'Saved',
      theme: {
        light: { ...seed.light, accent: '#ffffff' },
        dark: { accent: '#ffffff', accentForeground: '#000000', keyword: '#fca200' },
      },
    },
  ])
})

test('blocks hidden partial input and resets only the selected variant to the seed', () => {
  const story = Story.start(ThemeEditor, { seed, mode: 'dark', taken: [] })

  story
    .send(Message.PickedEditing({ editing: 'advanced' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'border', value: '#fedcba' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'border', value: '#fe' }))
    .send(Message.PickedMode({ mode: 'light' }))
    .send(Message.EditedColor({ mode: 'light', role: 'sidebar', value: '#abcd12' }))
    .send(Message.RequestedSave())

  expect(story.current.emitted).toEqual([])
  expect(story.model.variants.dark.palette.border).toBe('#fedcba')

  story
    .send(Message.PickedMode({ mode: 'dark' }))
    .send(Message.ClickedReset())
    .send(Message.RequestedSave())
    .emitted({
      _tag: 'Saved',
      theme: {
        ...seed,
        light: { ...seed.light, sidebar: '#abcd12' },
        overrides: { light: ['sidebar'], dark: [] },
      },
    })
})

test('rejects duplicate names after trimming and saves the corrected name immediately', () => {
  const story = Story.start(ThemeEditor, { seed, mode: 'light', taken: ['River'] })

  story.send(Message.EditedName({ name: '  RIVER ' })).send(Message.RequestedSave())

  expect(story.current.emitted).toEqual([])

  story
    .send(Message.EditedName({ name: '  Riverbank ' }))
    .send(Message.RequestedSave())
    .emitted({ _tag: 'Saved', theme: { ...seed, name: 'Riverbank' } })
})

test('reopening a saved theme keeps advanced edits when regenerating from a new accent', () => {
  const story = Story.start(ThemeEditor, {
    seed: {
      ...seed,
      dark: { ...seed.dark, keyword: '#1199ee' },
      overrides: { dark: ['keyword'], light: [] },
    },
    mode: 'dark',
    taken: [],
  })

  story
    .send(Message.EditedColor({ mode: 'dark', role: 'accent', value: '#abcdef' }))
    .send(Message.RequestedSave())

  expect(story.current.emitted).toMatchObject([
    { _tag: 'Saved', theme: { dark: { keyword: '#1199ee', accent: '#abcdef' } } },
  ])
})

test('an advanced action and selected row survive a simple accent edit with readable button text', () => {
  const story = Story.start(ThemeEditor, { seed, mode: 'dark', taken: [] })

  story
    .send(Message.PickedEditing({ editing: 'advanced' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'action', value: '#ffff00' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'action', value: '#551188' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'sidebarSelection', value: '#333333' }))
    .send(Message.PickedEditing({ editing: 'simple' }))
    .send(Message.EditedColor({ mode: 'dark', role: 'accent', value: '#feca21' }))
    .send(Message.RequestedSave())

  expect(story.current.emitted).toMatchObject([
    {
      _tag: 'Saved',
      theme: {
        dark: {
          accent: '#feca21',
          action: '#551188',
          actionForeground: '#ffffff',
          sidebarSelection: '#333333',
        },
      },
    },
  ])
})

test('a simple accent edit preserves the imported action pair in each T3 variant', () => {
  const file = parseThemeFile(
    JSON.stringify({
      name: 'Lagoon',
      version: 1,
      appearance: 'dark',
      colors: { messageAction: '#782f48', messageActionForeground: '#ffffff' },
      variants: { light: { messageAction: '#bdeeff', messageActionForeground: '#171717' } },
    }),
  )

  if (!file) {
    throw new Error('Expected a T3 theme')
  }

  const story = Story.start(ThemeEditor, { seed: file.theme, mode: 'dark', taken: [] })

  story
    .send(Message.EditedColor({ mode: 'dark', role: 'accent', value: '#aaff55' }))
    .send(Message.PickedMode({ mode: 'light' }))
    .send(Message.EditedColor({ mode: 'light', role: 'accent', value: '#771144' }))
    .send(Message.RequestedSave())

  expect(story.current.emitted).toMatchObject([
    {
      _tag: 'Saved',
      theme: {
        dark: { action: '#782f48', actionForeground: '#ffffff', accent: '#aaff55' },
        light: { action: '#bdeeff', actionForeground: '#171717', accent: '#771144' },
      },
    },
  ])
})

test('a marker-free Harness import retains independent actions but still derives linked actions', () => {
  const imported = parseThemeFile(
    JSON.stringify({
      ...seed,
      dark: { ...seed.dark, action: '#aaaaaa', actionForeground: '#101010' },
    }),
  )

  if (!imported) {
    throw new Error('Expected the Harness theme to load')
  }

  const story = Story.start(ThemeEditor, { seed: imported.theme, mode: 'dark', taken: [] })

  story
    .send(Message.EditedColor({ mode: 'dark', role: 'accent', value: '#ff8800' }))
    .send(Message.PickedMode({ mode: 'light' }))
    .send(Message.EditedColor({ mode: 'light', role: 'accent', value: '#5522ee' }))
    .send(Message.RequestedSave())

  expect(story.current.emitted).toMatchObject([
    {
      _tag: 'Saved',
      theme: {
        dark: { accent: '#ff8800', action: '#aaaaaa', actionForeground: '#101010' },
        light: { accent: '#5522ee', action: '#5522ee', actionForeground: '#ffffff' },
      },
    },
  ])
})
