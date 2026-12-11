import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { backdropFrames } from '../backdrop-frames.ts'
import { DitherSettings } from '../background-dither.ts'
import { backgroundVariables } from '../background.ts'
import type { Background } from '../background.ts'
import { ditheredImage } from '../dithered-images.ts'

const Variables = Schema.Record(Schema.String, Schema.String)

type Variables = typeof Variables.Type

const Dither = Schema.NullOr(DitherSettings)

const paintVariables = (node: HTMLElement, variables: Variables) => {
  for (const [name, value] of Object.entries(variables)) {
    node.style.setProperty(name, value)
  }
}

const PaintBackdrop = Mount.make(
  'PaintBackdrop',
  {
    args: { variables: Variables, image: Schema.instanceOf(Blob), dither: Dither },
    paint: (node: HTMLElement, { variables }) => paintVariables(node, variables),
  },
  (node: HTMLElement, _initial, changes) =>
    Effect.gen(function* () {
      let url: string | undefined

      const release = () => {
        if (url !== undefined) {
          URL.revokeObjectURL(url)
        }
      }

      yield* Effect.addFinalizer(() => Effect.sync(release))

      const sources = changes.pipe(
        Stream.tap(({ variables }) => Effect.sync(() => paintVariables(node, variables))),
      )

      yield* Stream.runForEach(backdropFrames(sources, ditheredImage), ({ image, pixelated }) =>
        Effect.sync(() => {
          release()

          url = URL.createObjectURL(image)

          node.style.setProperty('--backdrop-image', `url("${url}")`)

          node.style.setProperty('--backdrop-rendering', pixelated ? 'pixelated' : 'auto')
        }),
      )

      return Component.noop
    }),
)

export const paintBackdrop = (background: Background, image: Blob) =>
  PaintBackdrop({
    variables: backgroundVariables(background),
    image,
    dither:
      background.effect === 'Dither'
        ? {
            size: background.ditherSize,
            strength: background.ditherStrength / 100,
            contrast: background.ditherContrast / 100,
          }
        : null,
  })

export const backdrop = <M>(h: Html.H<M>, background: Background, image: Blob | null) =>
  image !== null &&
  h.div
    .class('backdrop')
    .attrs({ 'aria-hidden': 'true', 'data-effect': background.effect.toLowerCase() })
    .children(
      h.div.class('backdrop-image'),
      h.div.class('backdrop-overlay'),
      h.div.class('backdrop-fade'),
    )
