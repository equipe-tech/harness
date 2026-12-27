import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { chartScale } from '../chart-scale.ts'
import { ChartData } from '../figures.ts'

const plotWidth = (plot: HTMLElement) => Math.round(plot.clientWidth)

const MeasureChart = Mount.makeStream('MeasureChart', {}, (plot: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.gen(function* () {
      Queue.offerUnsafe(queue, plotWidth(plot))

      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(() => Queue.offerUnsafe(queue, plotWidth(plot)))

        observer.observe(plot)

        yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))
      }
    }),
  ).pipe(Stream.changes),
)

const ChartFigureMessage = UiSchema.TaggedEnum({
  MeasuredWidth: { width: Schema.Number },
  PointedAt: { index: Schema.Number },
  LeftChart: {},
  PressedArrow: { steps: Schema.Literals([-1, 1]) },
})

type H = Html.H<typeof ChartFigureMessage.Type>

type Scale = ReturnType<typeof chartScale>

const height = 150

const tipWidth = 180

const number = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 })

const measured = (value: number, unit: string) =>
  `${number(value)}${unit === '' || unit === '%' ? unit : ` ${unit}`}`

const gridLines = (h: H, { ticks, labeled, y, left, width }: Scale, unit: string) =>
  ticks.map((tick) =>
    h.g.children(
      h.line.class('chart-rule').attrs({
        x1: String(left),
        x2: String(width),
        y1: String(y(tick)),
        y2: String(y(tick)),
      }),
      labeled &&
        h.svgText
          .attrs({ x: String(left - 10), y: String(y(tick) + 4), 'text-anchor': 'end' })
          .children(measured(tick, unit)),
    ),
  )

const axisLabels = (h: H, labels: ReadonlyArray<string>, { x, every }: Scale) =>
  labels.flatMap((label, index) =>
    index % every === 0
      ? [
          h.svgText
            .attrs({
              x: String(x(index)),
              y: String(height - 3),
              'text-anchor': index === 0 ? 'start' : 'middle',
            })
            .children(label),
        ]
      : [],
  )

const pointTip = (h: H, chart: ChartData, scale: Scale, index: number) => {
  const x = scale.x(index)
  const flipped = x + tipWidth > scale.width
  const width = Math.min(tipWidth, scale.width)

  return h.g.class('chart-point').children(
    h.line.attrs({
      x1: String(x),
      x2: String(x),
      y1: String(scale.top),
      y2: String(scale.bottom),
    }),
    chart.series.map(({ values }) =>
      h.circle.attrs({ cx: String(x), cy: String(scale.y(values[index] ?? 0)), r: '3.5' }),
    ),
    h.foreignObject
      .attrs({
        x: String(flipped ? Math.max(0, x - width - 8) : x + 8),
        y: '0',
        width: String(width),
        height: String(height),
      })
      .children(
        h.div
          .class('chart-tip')
          .attr('data-flipped', flipped ? '' : undefined)
          .children(
            h.span.children(chart.labels[index] ?? ''),
            chart.series.map(({ name, values }) =>
              h.div.children(
                chart.series.length > 1 && h.span.children(name),
                measured(values[index] ?? 0, chart.unit),
              ),
            ),
          ),
      ),
  )
}

const linePath = (values: ReadonlyArray<number>, { x, y }: Scale) =>
  `M${values.map((value, index) => `${x(index).toFixed(1)} ${y(value).toFixed(1)}`).join('L')}`

const goalLine = (h: H, { goal }: ChartData, { left, width, y }: Scale) =>
  goal !== null &&
  h.g.children(
    h.line.class('chart-goal').attrs({
      x1: String(left),
      x2: String(width),
      y1: String(y(goal)),
      y2: String(y(goal)),
    }),
    h.svgText.attrs({ x: String(left + 4), y: String(y(goal) - 6) }).children('Goal'),
  )

const legend = (h: H, { series }: ChartData) =>
  series.length > 1 &&
  h.ul
    .class('chart-legend')
    .children(
      series.map(({ name }, index) =>
        h.li.children(
          h.svg
            .attrs({ viewBox: '0 0 16 4', 'aria-hidden': 'true' })
            .children(
              h.path.class('chart-series').attrs({ 'data-series': String(index), d: 'M1 2H15' }),
            ),
          name,
        ),
      ),
    )

const linePlot = (h: H, chart: ChartData, width: number, pointed: number | null) => {
  const scale = chartScale(chart, { width, height })
  const band = (scale.width - scale.left) / Math.max(1, chart.labels.length - 1)

  return h.svg.attrs({ viewBox: `0 0 ${width} ${height}`, height: String(height) }).children(
    gridLines(h, scale, chart.unit),
    axisLabels(h, chart.labels, scale),
    goalLine(h, chart, scale),
    chart.series.map(({ values }, index) =>
      h.path
        .class('chart-series')
        .attrs({ 'data-series': String(index), d: linePath(values, scale) }),
    ),
    pointed !== null && pointTip(h, chart, scale, pointed),
    chart.labels.map((label, index) =>
      h.rect
        .key(`${index}-${label}`)
        .class('chart-hit')
        .attrs({
          x: String(scale.x(index) - band / 2),
          y: '0',
          width: String(band),
          height: String(height),
        })
        .on('pointerenter', ChartFigureMessage.PointedAt({ index })),
    ),
  )
}

const barRows = (h: H, { labels, series, unit }: ChartData) => {
  const values = series[0]?.values ?? []
  const largest = Math.max(...values)

  return h.dl.class('chart-bars').children(
    labels.map((label, index) => {
      const value = values[index] ?? 0

      return h.div
        .key(`${index}-${label}`)
        .attr('data-largest', value === largest ? '' : undefined)
        .children(
          h.dt.children(label),
          h.dd.children(
            h.svg.attrs({ height: '8', 'aria-hidden': 'true' }).children(
              h.rect.attrs({
                width: `${largest === 0 ? 0 : (value / largest) * 100}%`,
                height: '8',
                rx: '4',
              }),
            ),
            h.span.children(measured(value, unit)),
          ),
        )
    }),
  )
}

export const ChartFigure = Html.component({
  name: 'ChartFigure',
  props: Schema.Struct({ chart: ChartData, title: Schema.String }),
  model: Schema.Struct({ width: Schema.Number, pointed: Schema.NullOr(Schema.Number) }),
  message: ChartFigureMessage,
}).make({
  init: () => ({ width: 0, pointed: null }),
  update: {
    MeasuredWidth: ($, { width }) => $.evolve({ width }),
    PointedAt: ($, { index }) => $.evolve({ pointed: index }),
    LeftChart: ($) => $.evolve({ pointed: null }),
    PressedArrow: ($, { steps }) => {
      const last = $.props.chart.labels.length - 1
      const start = steps > 0 ? -1 : last + 1

      return $.evolve({
        pointed: Math.min(last, Math.max(0, ($.model.pointed ?? start) + steps)),
      })
    },
  },
  view: (h, { width, pointed }) => {
    const { chart, title } = h.props

    if (chart.type === 'bar') {
      return barRows(h, chart)
    }

    return h.div.children(
      legend(h, chart),
      h.div
        .class('chart-plot')
        .attrs({
          tabindex: '0',
          role: 'group',
          'aria-label': title === '' ? 'Line chart' : `Line chart: ${title}`,
        })
        .onMount(
          MeasureChart().pipe(
            Mount.map((measuredWidth) =>
              ChartFigureMessage.MeasuredWidth({ width: measuredWidth }),
            ),
          ),
        )
        .on('pointerleave', ChartFigureMessage.LeftChart())
        .on('blur', ChartFigureMessage.LeftChart())
        .on(
          'keydown',
          ({ key }) => {
            const steps = { ArrowLeft: -1, ArrowRight: 1 } as const

            return key === 'ArrowLeft' || key === 'ArrowRight'
              ? ChartFigureMessage.PressedArrow({ steps: steps[key] })
              : undefined
          },
          { preventDefault: true },
        )
        .children(width > 0 && linePlot(h, chart, width, pointed)),
    )
  },
})
