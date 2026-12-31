import { Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { measuredOnResize } from '#components/MeasuredOnResize'

export const MeasureTableOverflow = Mount.makeStream(
  'MeasureTableOverflow',
  {},
  (table: HTMLElement) => {
    const area = table.parentElement

    return area === null
      ? Stream.never
      : measuredOnResize([area, table], () => area.scrollWidth > area.clientWidth)
  },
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
