import { TerminalTarget } from '@harness/contracts/user-terminal'
import type { TerminalSize } from '@harness/contracts/user-terminal'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { TerminalWatch } from '../services/TerminalWatch.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { inputChunks } from '../terminal-input.ts'
import { loadTerminalScreen } from '../terminal-screen.ts'

const TerminalNotice = Schema.Literals(['Ready', 'NotLoaded', 'InputLost'])

type TerminalNotice = typeof TerminalNotice.Type

const ShowTerminal = Mount.makeStream(
  'ShowTerminal',
  { args: TerminalTarget.fields },
  (container: HTMLElement, target) =>
    Stream.callback<TerminalNotice, never, TerminalWatch | WorkspaceClient>((notices) =>
      Effect.gen(function* () {
        const client = yield* WorkspaceClient
        const watch = yield* TerminalWatch
        const input = yield* Queue.unbounded<string>()
        const sizes = yield* Queue.sliding<TerminalSize>(1)
        const open = yield* Effect.tryPromise(loadTerminalScreen)

        const screen = yield* Effect.acquireRelease(
          Effect.try(() =>
            open(container, {
              typed: (data) => Queue.offerUnsafe(input, data),
              resized: (size) => Queue.offerUnsafe(sizes, size),
            }),
          ),
          (opened) => Effect.sync(() => opened.dispose()),
        )

        const sendInput = Effect.gen(function* () {
          const typed = yield* Queue.takeAll(input)

          yield* Effect.forEach(
            inputChunks(typed.join('')),
            (data) => client.WriteTerminal({ ...target, data }),
            { discard: true },
          ).pipe(
            Effect.andThen(Queue.offer(notices, 'Ready')),
            Effect.catch(() => Queue.offer(notices, 'InputLost')),
          )
        }).pipe(Effect.forever)

        const sendSizes = Queue.take(sizes).pipe(
          Effect.flatMap((size) => client.ResizeTerminal({ ...target, ...size })),
          Effect.ignore,
          Effect.forever,
        )

        let started = false

        yield* Effect.forkScoped(sendInput)

        yield* watch.screen(target).pipe(
          Stream.runForEach((frame) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => screen.show(frame))

              if (!started) {
                started = true

                yield* Effect.forkScoped(sendSizes)
              }
            }),
          ),
          Effect.ignore,
          Effect.forkScoped,
        )
      }).pipe(Effect.catch(() => Queue.offer(notices, 'NotLoaded'))),
    ).pipe(Stream.changes),
)

const TerminalViewMessage = UiSchema.TaggedEnum({ ChangedNotice: { notice: TerminalNotice } })

const noticeText: Record<Exclude<TerminalNotice, 'Ready'>, string> = {
  NotLoaded: 'Could not load the terminal. Reload the page.',
  InputLost: 'Some input did not reach the shell.',
}

export const TerminalView = Html.component({
  name: 'TerminalView',
  props: TerminalTarget,
  model: Schema.Struct({ notice: TerminalNotice }),
  message: TerminalViewMessage,
}).make({
  init: () => ({ notice: 'Ready' }),
  update: { ChangedNotice: ($, { notice }) => $.evolve({ notice }) },
  view: (h, { notice }) => {
    const { id, terminal } = h.props

    return h.div
      .class('terminal-view')
      .children(
        notice !== 'Ready' &&
          h.p.class('background-alert').attr('role', 'alert').children(noticeText[notice]),
        h.div
          .class('terminal-screen')
          .onMount(
            ShowTerminal({ id, terminal }).pipe(
              Mount.map((next) => TerminalViewMessage.ChangedNotice({ notice: next })),
            ),
          ),
      )
  },
})
