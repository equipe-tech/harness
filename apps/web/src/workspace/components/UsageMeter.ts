import type { Html } from 'effect/ui/html'

export const usageMeter = <M>(h: Html.H<M>, label: string, value: number) =>
  h.span
    .class('metric')
    .children(
      h.span(label),
      h.meter.attrs({ min: '0', max: '100', value: String(value), 'aria-label': label }),
      h.span.class('metric-value').children(`${value}%`),
    )
