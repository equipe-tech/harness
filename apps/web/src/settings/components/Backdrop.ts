import { Effect, Equal, Ref, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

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

const showImage = (node: HTMLElement, image: Blob) => {
  const url = URL.createObjectURL(image)

  node.style.setProperty('--backdrop-image', `url("${url}")`)

  return { image, url }
}

type Shown = { readonly image: Blob; readonly dither: typeof Dither.Type }

const shownImage = ({ image, dither }: Shown) =>
  dither === null ? Effect.succeed(image) : ditheredImage(image, dither)

const sameImage = (left: Shown, right: Shown) =>
  left.image === right.image && Equal.equals(left.dither, right.dither)

const PaintBackdrop = Mount.make(
  'PaintBackdrop',
  {
    args: { variables: Variables, image: Schema.instanceOf(Blob), dither: Dither },
    paint: (node: HTMLElement, { variables }) => paintVariables(node, variables),
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      paintVariables(node, initial.variables)

      const first = yield* shownImage(initial)

      const shown = yield* Effect.acquireRelease(
        Effect.sync(() => Ref.makeUnsafe(showImage(node, first))),
        (ref) => Effect.map(Ref.get(ref), ({ url }) => URL.revokeObjectURL(url)),
      )

      yield* changes.pipe(
        Stream.tap(({ variables }) => Effect.sync(() => paintVariables(node, variables))),
        Stream.changesWith(sameImage),
        Stream.debounce('80 millis'),
        Stream.mapEffect(shownImage),
        Stream.runForEach((image) =>
          Effect.gen(function* () {
            const previous = yield* Ref.get(shown)

            if (previous.image !== image) {
              yield* Ref.set(shown, showImage(node, image))

              URL.revokeObjectURL(previous.url)
            }
          }),
        ),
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
