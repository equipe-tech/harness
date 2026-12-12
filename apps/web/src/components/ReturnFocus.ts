import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'

export const ReturnFocus = Mount.make(
  'ReturnFocus',
  { args: { container: Schema.String, target: Schema.String } },
  (button: HTMLButtonElement, { container, target }) =>
    Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (button.ownerDocument?.activeElement === button) {
          button
            .closest(container)
            ?.querySelector<HTMLElement>(target)
            ?.focus({ preventScroll: true })
        }
      }),
    ).pipe(Effect.as(Component.noop)),
)
