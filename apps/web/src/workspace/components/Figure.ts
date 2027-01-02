import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { Figure, FigureHeading } from '../figures.ts'
import { ChartFigure } from './ChartFigure.ts'
import { FlowFigure } from './FlowFigure.ts'
import { VisualPage } from './VisualPage.ts'

const headingText = <M>(h: Html.H<M>, { label, value }: FigureHeading) =>
  h.figcaption.children(
    label !== undefined && h.span.class('figure-label').children(label),
    value !== undefined && h.strong.class('figure-value').children(value),
  )

const hasHeading = ({ label, value }: FigureHeading) => label !== undefined || value !== undefined

const figureHead = <M>(h: Html.H<M>, heading: FigureHeading) =>
  hasHeading(heading) && h.div.class('figure-head').children(headingText(h, heading))

const figureFrame = <M, R>(h: Html.H<M>, heading: FigureHeading, content: View.Input<M, R>) =>
  h.figure.class('figure').children(figureHead(h, heading), content)

const DataFigure = Html.component({
  name: 'DataFigure',
  slots: ['heading', 'chart', 'table'],
  props: Schema.Struct({}),
  model: Schema.Struct({ table: Schema.Boolean }),
  message: UiSchema.TaggedEnum({ ToggledTable: {} }),
}).make({
  init: () => ({ table: false }),
  update: { ToggledTable: ($) => $.evolve({ table: !$.model.table }) },
  view: (h, { table }) =>
    h.figure
      .class('figure')
      .attr('data-thread-find-heading', '')
      .children(
        h.div.class('figure-head').children(
          h.slots.heading,
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
            .attrs({
              type: 'button',
              'aria-label': 'Show the numbers',
              'aria-pressed': `${table}`,
            })
            .on('click', { _tag: 'ToggledTable' })
            .children(icon(h, 'list')),
        ),
        table ? h.slots.table : h.slots.chart,
      ),
})

type PageOptions<M> = {
  readonly streaming: boolean
  readonly pages: boolean
  readonly answered: ((text: string) => M) | undefined
}

export const figureView = <M, R>(
  h: Html.H<M>,
  key: string,
  figure: Figure,
  source: View.Input<M, R>,
  { streaming, pages, answered }: PageOptions<M>,
) => {
  const { heading } = figure
  const title = heading.label ?? heading.value ?? ''

  switch (figure._tag) {
    case 'Chart':
      return DataFigure(h, {
        key,
        props: {},
        slots: {
          heading: headingText(h, heading),
          chart: ChartFigure(h, { key: 'chart', props: { chart: figure.chart, title } }),
          table: source,
        },
      })
    case 'Flow':
      return FlowFigure(h, {
        key,
        props: { rows: figure.rows, title },
        slots: { heading: figureHead(h, heading) },
      })
    case 'Page':
      if (!pages) {
        return figureFrame(h, heading, source)
      }

      return figureFrame(
        h,
        heading,
        streaming
          ? h.p
              .class('visual-page-notice')
              .attrs({ role: 'status', 'data-thread-find-ignore': '' })
              .children('Drawing…')
          : VisualPage(h, {
              key,
              props: { html: figure.html, width: figure.width, title },
              ...(answered && { onEmit: { Answered: ({ text }) => answered(text) } }),
            }),
      )
  }
}
