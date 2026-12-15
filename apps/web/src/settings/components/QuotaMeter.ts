import type { Html } from 'effect/ui/html'

const tickCount = 7

export const quotaBar = <M>(h: Html.H<M>, percent: number, label: string) =>
  h.meter.attrs({ min: '0', max: '100', value: String(percent), 'aria-label': label })

export const quotaTicks = <M>(h: Html.H<M>, percent: number) => {
  const lit = percent <= 0 ? 0 : Math.max(1, Math.round((percent * tickCount) / 100))

  return h.span
    .class('quota-ticks')
    .attr('aria-hidden', 'true')
    .children(
      Array.from({ length: tickCount }, (_, index) =>
        h.span.class('quota-tick').attr('data-lit', index < lit ? '' : undefined),
      ),
    )
}
