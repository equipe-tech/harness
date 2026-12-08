import { Effect, Ref, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { backgroundVariables } from '../background.ts'
import type { Background } from '../background.ts'

const Variables = Schema.Record(Schema.String, Schema.String)

type Variables = typeof Variables.Type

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

export const PaintBackdrop = Mount.make(
  'PaintBackdrop',
  {
    args: { variables: Variables, image: Schema.instanceOf(Blob) },
    paint: (node: HTMLElement, { variables }) => paintVariables(node, variables),
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const shown = yield* Effect.acquireRelease(
        Effect.sync(() => {
          paintVariables(node, initial.variables)

          return Ref.makeUnsafe(showImage(node, initial.image))
        }),
        (ref) => Effect.map(Ref.get(ref), ({ url }) => URL.revokeObjectURL(url)),
      )

      yield* Stream.runForEach(changes, ({ variables, image }) =>
        Effect.gen(function* () {
          paintVariables(node, variables)

          const previous = yield* Ref.get(shown)

          if (previous.image !== image) {
            yield* Ref.set(shown, showImage(node, image))

            URL.revokeObjectURL(previous.url)
          }
        }),
      )

      return Component.noop
    }),
)

export const paintBackdrop = (background: Background, image: Blob) =>
  PaintBackdrop({ variables: backgroundVariables(background), image })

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
