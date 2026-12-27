import { expect, test } from 'bun:test'

import { Effect, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { defaultTerminal, TerminalPreferences } from '../terminal-preferences.ts'
import { TerminalPage } from './TerminalPage.ts'

const Page = Html.component({
  name: 'TerminalPagePlay',
  model: Schema.Struct({ terminal: TerminalPreferences }),
  message: TerminalPreferences,
}).make({
  init: () => ({ terminal: { ...defaultTerminal, scrollback: 20 } }),
  update: ($, terminal) => $.evolve({ terminal }),
  view: (h, { terminal }) =>
    TerminalPage(h, {
      props: { terminal },
      onEmit: { RequestedTerminal: (event) => event.terminal },
    }),
})

test('changes one choice at a time, keeps spaces while a font is typed and resets them all', () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Page, {})
    const terminal = () => play.root.model()?.terminal
    const font = HtmlLocator.role('textbox', { name: 'Font' })

    yield* play.click(HtmlLocator.role('combobox', { name: 'Theme' }))

    yield* play.click(HtmlLocator.role('option', { name: 'Tokyo Night' }))

    yield* play.type(font, 'JetBrains ')

    yield* play.expect(font).toHaveValue('JetBrains ')

    yield* play.click(HtmlLocator.role('radio', { name: 'Bar' }))

    yield* play.click(HtmlLocator.role('switch', { name: 'Blinking cursor' }))

    expect(terminal()).toEqual({
      theme: 'Tokyo Night',
      font: 'JetBrains ',
      fontSize: 12,
      lineHeight: 120,
      cursor: 'Bar',
      cursorBlink: false,
      scrollback: 20,
    })

    yield* play.click(HtmlLocator.role('button', { name: 'Reset to defaults' }))

    expect(terminal()).toEqual({
      theme: 'Harness',
      font: '',
      fontSize: 12,
      lineHeight: 120,
      cursor: 'Block',
      cursorBlink: true,
      scrollback: 5,
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
