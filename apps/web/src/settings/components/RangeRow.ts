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
) =>
  h.div
    .key(id)
    .class('settings-row')
    .children(
      h.label.class('settings-row-title').attr('for', id).children(range.label),
      h.div.class('settings-row-control').children(
        h.input
          .class('range')
          .attrs({
            id,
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
