import type { Html } from 'effect/ui/html'

import { styleVariables } from '#components/StyleVariables'

import { backgroundVariables } from '../background.ts'
import type { Background } from '../background.ts'

export const PaintBackdrop = styleVariables('PaintBackdrop')

export const paintBackdrop = (background: Background, image: string | null) =>
  PaintBackdrop({ variables: backgroundVariables(background, image) })

export const backdrop = <M>(h: Html.H<M>, background: Background, image: string | null) =>
  image !== null &&
  h.div
    .class('backdrop')
    .attrs({ 'aria-hidden': 'true', 'data-effect': background.effect.toLowerCase() })
    .children(
      h.div.class('backdrop-image'),
      h.div.class('backdrop-overlay'),
      h.div.class('backdrop-fade'),
    )
