import { Effect, Schema, Stream } from 'effect'
import { Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { loadTerminalScreen } from '../../workspace/terminal-screen.ts'
import { TerminalPreferences } from '../terminal-preferences.ts'

const sampleOutput = [
  '\u001B[1;36mstorefront\u001B[0m on \u001B[1;35m\uF418 main\u001B[0m \u001B[1;31m[!]\u001B[0m',
  '\u001B[1;32m❯\u001B[0m git \u001B[36mdiff\u001B[0m \u001B[33m"src/cart.ts"\u001B[0m',
  '\u001B[1mdiff --git a/src/cart.ts b/src/cart.ts\u001B[0m',
  '\u001B[36m@@ -1 +1 @@\u001B[0m',
  '\u001B[31m-const total = 0\u001B[0m',
  '\u001B[32m+const total = sum(items)\u001B[0m',
  '\u001B[90m2 tests\u001B[0m \u001B[92m✓ passed\u001B[0m \u001B[94mhttp://localhost:3000\u001B[0m',
  '\u001B[1;32m❯\u001B[0m ',
].join('\r\n')

const TerminalSampleMessage = UiSchema.TaggedEnum({ FailedSample: {} })

const ShowSample = Mount.make(
  'ShowTerminalSample',
  { args: { look: TerminalPreferences } },
  (container: HTMLElement, { look }, changes) =>
    Effect.gen(function* () {
      const open = yield* Effect.tryPromise(loadTerminalScreen)

      const screen = yield* Effect.acquireRelease(
        Effect.try(() => open(container, look)),
        (opened) => Effect.sync(() => opened.dispose()),
      )

      yield* Effect.promise(() => screen.show({ _tag: 'Snapshot', output: sampleOutput }))

      yield* Stream.runForEach(changes, (next) => Effect.sync(() => screen.restyle(next.look)))
    }).pipe(
      Effect.as(Component.noop),
      Effect.catch(() => Effect.succeed(TerminalSampleMessage.FailedSample())),
    ),
)

export const TerminalSample = Html.component({
  name: 'TerminalSample',
  props: Schema.Struct({ look: TerminalPreferences }),
  model: Schema.Struct({ failed: Schema.Boolean }),
  message: TerminalSampleMessage,
}).make({
  init: () => ({ failed: false }),
  update: { FailedSample: ($) => $.evolve({ failed: true }) },
  view: (h, { failed }) =>
    failed
      ? h.p.class('background-alert').attr('role', 'alert').children('Could not load the preview.')
      : h.div
          .class('terminal-sample')
          .attrs({ role: 'img', 'aria-label': 'Terminal preview' })
          .children(
            h.div
              .class('terminal-screen')
              .attr('inert', '')
              .onMount(ShowSample({ look: h.props.look })),
          ),
})
