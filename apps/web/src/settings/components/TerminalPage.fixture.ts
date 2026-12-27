import { Effect, Schema } from 'effect'
import { BrowserHost, Html } from 'effect/ui/html'

import { defaultTerminal, TerminalPreferences } from '../terminal-preferences.ts'
import { TerminalPage } from './TerminalPage.ts'

Object.defineProperty(WebGL2RenderingContext.prototype, 'getParameter', {
  value: () => {
    throw new Error('WebGL is not available.')
  },
})

const Page = Html.component({
  name: 'TerminalPageFixture',
  model: Schema.Struct({ terminal: TerminalPreferences }),
  message: TerminalPreferences,
}).make({
  init: () => ({ terminal: defaultTerminal }),
  update: ($, terminal) => $.evolve({ terminal }),
  view: (h, { terminal }) =>
    TerminalPage(h, {
      props: { terminal },
      onEmit: { RequestedTerminal: (event) => event.terminal },
    }),
})

Effect.andThen(BrowserHost.mountEffect(Page, {}, document.body), Effect.never).pipe(
  Effect.scoped,
  Effect.runFork,
)
