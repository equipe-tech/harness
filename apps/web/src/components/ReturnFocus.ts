import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'

export const ReturnFocus = Mount.make(
  'ReturnFocus',
  { args: { container: Schema.String, target: Schema.String } },
  (element: HTMLElement, { container, target }) =>
    Effect.addFinalizer(() =>
      Effect.sync(() => {
        const active = element.ownerDocument?.activeElement

        if (active && element.contains(active)) {
          element
            .closest(container)
            ?.querySelector<HTMLElement>(target)
            ?.focus({ preventScroll: true })
        }
      }),
    ).pipe(Effect.as(Component.noop)),
)
