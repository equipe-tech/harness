import { test } from 'bun:test'

import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { FocusField } from '#components/Input'

import { terminalSearchBar } from './TerminalSearchBar.ts'

const Bar = Html.component({
  name: 'Bar',
  model: Schema.Struct({ query: Schema.String }),
  message: Schema.Literals(['Edited', 'Stepped', 'Closed']),
}).make({
  init: () => ({ query: 'error' }),
  update: ($) => $.model,
  view: (h, { query }) =>
    terminalSearchBar(h, 'bar', { query, direction: 'Next', step: 0 }, null, {
      edited: () => 'Edited' as const,
      stepped: () => 'Stepped' as const,
      closed: 'Closed' as const,
    }),
})

test('keeps the find shortcut from the conversation while the terminal search has the focus', () => {
  const field = HtmlLocator.role('textbox', { name: 'Find' })

  HtmlScene.start(Bar, {})
    .mounted(FocusField)
    .keydown(field, 'f', { meta: true })
    .expectDefaultPrevented()
    .keydown(field, 'f')
    .expectIgnored()
})
