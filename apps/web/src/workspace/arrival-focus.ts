import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'

import { placeOf } from './composer-focus.ts'

export const Arrival = Schema.Literals(['Heading', 'Question'])

type Arrival = typeof Arrival.Type

const releasesFocus = (element: Element | null, target: Arrival) => {
  if (element === null || !element.checkVisibility()) {
    return true
  }

  const spot = placeOf(element)

  return (
    spot === 'Free' ||
    (spot === 'Arrival' && target === 'Question') ||
    (spot === 'Control' && element.closest('.sheet') !== null)
  )
}

export const FocusArrival = Mount.make(
  'FocusArrival',
  { args: { target: Arrival } },
  (element: HTMLElement, { target }) =>
    Effect.sync(() => {
      if (
        typeof document !== 'undefined' &&
        document.querySelector('dialog[open]') === null &&
        releasesFocus(document.activeElement, target)
      ) {
        element.focus({ preventScroll: true })
      }

      return Component.noop
    }),
)

export const arrivalAttributes = (arrived: boolean) => ({
  tabindex: arrived ? '-1' : undefined,
  'data-arrival': arrived ? '' : undefined,
})
