import type { Html } from 'effect/ui/html'

import type { FlowCell, FlowRow } from '../flow-layout.ts'

const cellView = <M>(h: Html.H<M>, { label, note, key, repeated }: FlowCell, index: number) =>
  h.div
    .key(`${index}-${label}`)
    .class('flow-step')
    .attrs({ 'data-key': key ? '' : undefined, 'data-repeated': repeated ? '' : undefined })
    .children(h.span.children(label), note !== undefined && h.small.children(note))

const spoken = (rows: ReadonlyArray<FlowRow>) =>
  rows
    .map(({ start, branched, cells }, index) => {
      const above = rows[index - 1]
      const origin = branched ? above?.cells[start - above.start] : undefined

      return [...(origin ? [origin] : []), ...cells]
        .map(({ label, note }) => (note === undefined ? label : `${label} (${note})`))
        .join(', then ')
    })
    .join('. ')

export const flowFigure = <M>(h: Html.H<M>, rows: ReadonlyArray<FlowRow>) =>
  h.div
    .class('flow')
    .attrs({
      role: 'img',
      'aria-label': spoken(rows),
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
