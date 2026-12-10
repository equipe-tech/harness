import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

export const MeasureTableOverflow = Mount.makeStream(
  'MeasureTableOverflow',
  {},
  (table: HTMLElement) =>
    Stream.callback<boolean>((queue) =>
      Effect.gen(function* () {
        const area = table.parentElement

        if (area === null) {
          return
        }

        const report = () => Queue.offerUnsafe(queue, area.scrollWidth > area.clientWidth)

        report()

        if (typeof ResizeObserver !== 'undefined') {
          const observer = new ResizeObserver(report)

          observer.observe(area)

          observer.observe(table)

          yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
        }
      }),
    ).pipe(Stream.changes),
)

const MarkdownTableMessage = UiSchema.TaggedEnum({
  MeasuredOverflow: { overflowing: Schema.Boolean },
})

export const MarkdownTable = Html.component({
  name: 'MarkdownTable',
  slots: ['rows'],
  props: Schema.Struct({}),
  model: Schema.Struct({ overflowing: Schema.Boolean }),
  message: MarkdownTableMessage,
}).make({
  init: () => ({ overflowing: false }),
  update: {
    MeasuredOverflow: ($, { overflowing }) => $.evolve({ overflowing }),
  },
  view: (h, { overflowing }) =>
    h.div
      .class('markdown-table')
      .attrs(overflowing ? { tabindex: '0', role: 'region', 'aria-label': 'Scrollable table' } : {})
      .children(
        h.table
          .onMount(
            MeasureTableOverflow().pipe(
              Mount.map((overflowing) => MarkdownTableMessage.MeasuredOverflow({ overflowing })),
            ),
          )
          .children(h.slots.rows),
      ),
})
