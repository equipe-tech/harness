import type { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

import { shortModelName } from '../model-name.ts'
import type { ChosenModel } from '../model-settings.ts'

const nameOf = ({ choice, model }: ChosenModel) => choice?.name ?? model

const shownNames = 2
const shownIcons = 3

export const modelStackTitle = (models: ReadonlyArray<ChosenModel>) => models.map(nameOf).join(', ')

export const modelStack = <M>(h: Html.H<M>, models: ReadonlyArray<ChosenModel>) => {
  const names = models.slice(0, shownNames).map((chosen) => shortModelName(nameOf(chosen)))
  const more = models.length - names.length
  const hidden = models.length - shownIcons

  return [
    h.span
      .class('model-stack')
      .attr('aria-hidden', 'true')
      .children(
        ...models
          .slice(0, shownIcons)
          .map(({ choice }) => choice && providerIcon(h, choice.provider)),
        hidden > 0 && h.span.class('model-stack-more').children(`+${hidden}`),
      ),
    h.span.class('truncate').children([...names, ...(more > 0 ? [`${more} more`] : [])].join(', ')),
    h.span.class('model-effort').children(`${models.length} models`),
  ]
}
