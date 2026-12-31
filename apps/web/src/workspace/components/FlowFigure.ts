import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'

import { FlowRow } from '../flow-layout.ts'
import type { FlowCell } from '../flow-layout.ts'
import { CopyButton } from './CopyButton.ts'
import { InlineZoom } from './InlineZoom.ts'
import { ZoomViewer } from './ZoomViewer.ts'

const cellView = <M>(h: Html.H<M>, { label, note, key, repeated }: FlowCell, index: number) =>
  h.div
    .key(`${index}-${label}`)
    .class('flow-step')
    .attrs({ 'data-key': key ? '' : undefined, 'data-repeated': repeated ? '' : undefined })
    .children(h.span.children(label), note !== undefined && h.small.children(note))

const pathLines = (rows: ReadonlyArray<FlowRow>, arrow: string) =>
  rows.map(({ start, branched, cells }, index) => {
    const above = rows[index - 1]
    const origin = branched ? above?.cells[start - above.start] : undefined

    return [...(origin ? [origin] : []), ...cells]
      .map(({ label, note }) => (note === undefined ? label : `${label} (${note})`))
      .join(arrow)
  })

const flowDrawing = <M>(h: Html.H<M>, rows: ReadonlyArray<FlowRow>) =>
  h.div
    .class('flow')
    .attrs({
      role: 'img',
      'aria-label': pathLines(rows, ', then ').join('. '),
      'data-columns': String(Math.max(...rows.map(({ start, cells }) => start + cells.length))),
    })
    .children(
      rows.map(({ start, branched, cells }, index) =>
        h.div
          .key(String(index))
          .class('flow-row')
          .attr('data-branched', branched ? '' : undefined)
          .children(
            Array.from({ length: start }, (_, gap) => h.span.key(`gap-${gap}`)),
            cells.map((cell, column) => cellView(h, cell, column)),
          ),
      ),
    )

const FlowFigureMessage = UiSchema.TaggedEnum({ OpenedFlow: {}, ClosedFlow: {} })

const iconButton = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

export const FlowFigure = Html.component({
  name: 'FlowFigure',
  slots: ['heading'],
  props: Schema.Struct({ rows: Schema.Array(FlowRow), title: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: FlowFigureMessage,
}).make({
  init: () => ({ open: false }),
  update: {
    OpenedFlow: ($) => $.evolve({ open: true }),
    ClosedFlow: ($) => $.evolve({ open: false }),
  },
  view: (h, { open }) => {
    const { rows, title } = h.props
    const name = title === '' ? 'Flowchart' : title

    return h.figure.class('figure flow-figure').children(
      h.slots.heading,
      InlineZoom(h, {
        key: 'inline',
        props: { label: name },
        slots: { content: flowDrawing(h, rows) },
      }),
      h.div.class('flow-actions').children(
        CopyButton(h, {
          key: 'copy',
          props: { text: pathLines(rows, ' -> ').join('\n'), label: 'Copy flowchart' },
        }),
        h.button
          .class(iconButton)
          .attrs({ type: 'button', 'aria-label': 'Expand flowchart', 'aria-haspopup': 'dialog' })
          .on('click', FlowFigureMessage.OpenedFlow())
          .children(icon(h, 'expand')),
      ),
      dialogFrame(h, {
        key: 'flow',
        open,
        closed: FlowFigureMessage.ClosedFlow(),
        viewportClass: 'flow-viewport',
        popup: (dialog) =>
          dialog
            .popup(h.div.class('dialog flow-dialog'))
            .attr('aria-label', name)
            .children(
              ZoomViewer(h, {
                key: 'viewer',
                props: { label: name },
                slots: {
                  tools: dialog
                    .initialFocus(dialog.close(h.button.class(iconButton)))
                    .attr('aria-label', 'Close flowchart')
                    .children(icon(h, 'close')),
                  content: flowDrawing(h, rows),
                },
              }),
            ),
      }),
    )
  },
})
