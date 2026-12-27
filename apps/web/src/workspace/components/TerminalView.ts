import { TerminalTarget } from '@harness/contracts/user-terminal'
import type { TerminalFrame, TerminalSize } from '@harness/contracts/user-terminal'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { TerminalPreferences } from '../../settings/terminal-preferences.ts'
import { TerminalInput } from '../services/TerminalInput.ts'
import { TerminalWatch } from '../services/TerminalWatch.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { loadTerminalScreen } from '../terminal-screen.ts'

const ScreenState = Schema.Literals(['Connected', 'Disconnected', 'NotStarted', 'NotLoaded'])

const TerminalViewMessage = UiSchema.TaggedEnum({
  ChangedScreen: { screen: ScreenState },
  ChangedInput: { lost: Schema.Boolean },
})

type Notice = typeof TerminalViewMessage.Type

const resizeRetry = '1 second'

const ShowTerminal = Mount.makeStream(
  'ShowTerminal',
  { args: { target: TerminalTarget, look: TerminalPreferences } },
  (container: HTMLElement, { target, look }, changes) =>
    Stream.callback<Notice, never, TerminalInput | TerminalWatch | WorkspaceClient>((notices) => {
      const changed = (screen: typeof ScreenState.Type) =>
        Queue.offer(notices, TerminalViewMessage.ChangedScreen({ screen }))

      return Effect.gen(function* () {
        const client = yield* WorkspaceClient
        const watch = yield* TerminalWatch
        const input = yield* TerminalInput
        const sizes = yield* Queue.sliding<TerminalSize>(1)
        const early: Array<string> = []
        const open = yield* Effect.tryPromise(loadTerminalScreen)

        let run = 0
        let shown = false
        let started = false

        const typed = (data: string) => {
          if (started) {
            input.send(target, { run, data })
          } else {
            early.push(data)
          }
        }

        const sendEarly = () => {
          for (const data of early.splice(0)) {
            input.send(target, { run, data })
          }
        }

        yield* Effect.addFinalizer(() => Effect.sync(sendEarly))

        const screen = yield* Effect.acquireRelease(
          Effect.try(() =>
            open(container, look, { typed, resized: (size) => Queue.offerUnsafe(sizes, size) }),
          ),
          (opened) => Effect.sync(() => opened.dispose()),
        )

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            input.watchLoss(target, (lost) =>
              Queue.offerUnsafe(notices, TerminalViewMessage.ChangedInput({ lost })),
            ),
          ),
          (stop) => Effect.sync(stop),
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => screen.restyle(next.look)),
        ).pipe(Effect.forkScoped)

        const sendSize = Effect.gen(function* () {
          const size = yield* Queue.take(sizes)

          const sent = yield* client.ResizeTerminal({ ...target, ...size }).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          )

          if (sent) {
            if (!started) {
              started = true

              sendEarly()

              yield* changed('Connected')
            }

            return
          }

          if (!started) {
            yield* changed('NotStarted')
          }

          yield* Effect.sleep(resizeRetry)

          if ((yield* Queue.size(sizes)) === 0) {
            yield* Queue.offer(sizes, size)
          }
        })

        const show = (frame: TerminalFrame) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => screen.show(frame))

            run = frame.run

            if (!shown) {
              shown = true

              yield* Effect.forkScoped(Effect.forever(sendSize))
            }

            if (started) {
              yield* changed('Connected')
            }
          })

        yield* watch
          .screen(target, changed('Disconnected'))
          .pipe(Stream.runForEach(show), Effect.ignore, Effect.forkScoped)
      }).pipe(Effect.catch(() => changed('NotLoaded')))
    }).pipe(Stream.changes),
)

const screenText: Record<Exclude<typeof ScreenState.Type, 'Connected'>, string> = {
  Disconnected: 'The screen is not up to date. Reconnecting…',
  NotStarted: 'Could not start the shell. Retrying…',
  NotLoaded: 'Could not load the terminal. Reload the page.',
}

export const TerminalView = Html.component({
  name: 'TerminalView',
  props: Schema.Struct({ target: TerminalTarget, look: TerminalPreferences }),
  model: Schema.Struct({ screen: ScreenState, lost: Schema.Boolean }),
  message: TerminalViewMessage,
}).make({
  init: () => ({ screen: 'Connected', lost: false }),
  update: {
    ChangedScreen: ($, { screen }) => $.evolve({ screen }),
    ChangedInput: ($, { lost }) => $.evolve({ lost }),
  },
  view: (h, { screen, lost }) => {
    const { target, look } = h.props

    return h.div
      .class('terminal-view')
      .children(
        screen !== 'Connected' &&
          h.p.class('background-alert').attr('role', 'alert').children(screenText[screen]),
        lost &&
          h.p
            .class('background-alert')
            .attr('role', 'alert')
            .children('Some input did not reach the shell.'),
        h.div.class('terminal-screen').onMount(ShowTerminal({ target, look })),
      )
  },
})
