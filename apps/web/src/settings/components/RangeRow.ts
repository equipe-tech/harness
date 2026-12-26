import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { styleVariables } from '#components/StyleVariables'

const RangeFill = styleVariables('RangeFill')

type Range = {
  readonly label: string
  readonly min: number
  readonly max: number
  readonly unit: string
}

export const rangeRow = <M>(
  h: Html.H<M>,
  id: string,
  range: Range,
  value: number,
  moved: (value: number) => M,
  options?: { readonly disabled: boolean; readonly detail: string; readonly action: View.Input<M> },
) =>
  h.div
    .key(id)
    .class('settings-row')
    .children(
      h.div.class('settings-row-text').children(
        h.label.class('settings-row-title').attr('for', id).children(range.label),
        options &&
          h.span
            .class('settings-row-detail')
            .attr('id', id + '-detail')
            .children(options.detail, ' ', options.action),
      ),
      h.div.class('settings-row-control').children(
        h.input
          .class('range')
          .disabled(options?.disabled ?? false)
          .attrs({
            id,
            'aria-describedby': options ? id + '-detail' : undefined,
            type: 'range',
            min: `${range.min}`,
            max: `${range.max}`,
            step: '1',
          })
          .value(`${value}`)
          .onMount(
            RangeFill({
              variables: {
                '--range-fill': `${((value - range.min) / (range.max - range.min)) * 100}%`,
              },
            }),
          )
          .on('input', (event) => moved(Number(event.value))),
        h.output.class('range-value').attr('for', id).children(`${value}${range.unit}`),
      ),
    )
