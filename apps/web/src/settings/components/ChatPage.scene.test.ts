import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { defaultPreferences } from '../preferences.ts'
import { ChatPage, ChatPageEvents } from './ChatPage.ts'

test('each composer switch changes only its own preference', () => {
  const preferences = { ...defaultPreferences, chatWidth: 'Wide' } as const

  HtmlScene.start(ChatPage, { preferences })
    .click(HtmlLocator.role('switch', { name: 'Show skills in slash menu' }))
    .emitted(
      ChatPageEvents.RequestedPreferences({
        preferences: { ...preferences, skillsInSlashMenu: false },
      }),
    )
    .click(HtmlLocator.role('switch', { name: 'Esc stops the running agent' }))
    .emitted(
      ChatPageEvents.RequestedPreferences({
        preferences: { ...preferences, escapeStopsRun: true },
      }),
    )
})
