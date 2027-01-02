import { Effect, Equal, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { WorkDisplay } from '../../settings/preferences.ts'
import type { conversationPages } from '../conversation-pages.ts'
import { messageRevealer } from '../message-reveal.ts'
import { OpenedMessage } from '../opened-message.ts'
import { RunFolds, RunFoldsMessage, RunFoldStates } from './RunFold.ts'

const Target = Schema.Struct({ ...OpenedMessage.fields, row: Schema.Natural })

const RevealMessage = UiSchema.TaggedEnum({
  MissedRow: { row: Schema.Natural },
  ShowedRow: {},
})

const TrackOpenedMessage = Mount.makeStream(
  'TrackOpenedMessage',
  { args: { target: Schema.NullOr(Target) } },
  (node: HTMLElement, _initial, changes) =>
    Stream.callback<typeof RevealMessage.Type>((queue) =>
      Effect.gen(function* () {
        if (typeof ResizeObserver === 'undefined') {
          return
        }

        const timeline = node.closest<HTMLElement>('.timeline')

        if (timeline === null) {
          return
        }

        const listening = new AbortController()
        let current: typeof Target.Type | null = null

        const revealer = messageRevealer(timeline, listening.signal, {
          missing: () => {
            if (current !== null) {
              Queue.offerUnsafe(queue, RevealMessage.MissedRow({ row: current.row }))
            }
          },
          shown: () => Queue.offerUnsafe(queue, RevealMessage.ShowedRow()),
        })

        yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

        yield* Stream.runForEach(changes, ({ target }) =>
          Effect.sync(() => {
            if (target !== null && !Equal.equals(target, current)) {
              revealer.start(target)
            }

            current = target
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

export const MessageReveal = Html.component({
  name: 'MessageReveal',
  props: Schema.Struct({
    target: Schema.NullOr(Target),
    folds: Schema.optionalKey(RunFoldStates),
    display: WorkDisplay,
  }),
  model: Schema.Struct({}),
  reads: { choices: { provider: RunFolds } },
  message: RevealMessage,
  events: UiSchema.TaggedEnum({ Showed: {} }),
}).make({
  init: () => ({}),
  update: {
    MissedRow: ($, { row }) => {
      const { folds = [], display } = $.props

      const fold = folds.find(
        ({ sequence, through, expanded }) => !expanded && sequence <= row && row <= through,
      )

      return fold === undefined
        ? $.model
        : $.send(
            RunFolds,
            RunFoldsMessage.ToggledRunFold({
              sequence: fold.sequence,
              choice: { display, expanded: true },
            }),
          )
    },
    ShowedRow: ($) => $.emit({ _tag: 'Showed' }),
  },
  view: (h) => h.span.attr('hidden', '').onMount(TrackOpenedMessage({ target: h.props.target })),
})

type Pages = ReturnType<typeof conversationPages>

export const openedRow = (
  { history, latest }: Pick<Pages, 'history' | 'latest'>,
  opened: OpenedMessage,
): typeof Target.Type => {
  const rows = [...history.items, ...latest.items].flatMap((page) => page.rows)

  const near = rows.findLast(({ sequence }) => sequence <= opened.sequence)
  const folded = near?._tag === 'RunFold' && opened.sequence <= near.through

  return { ...opened, row: folded ? opened.sequence : (near?.sequence ?? opened.sequence) }
}
