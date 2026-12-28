import { Effect, Stream } from 'effect'
import { Subscription } from 'effect/ui'

const attribute = 'data-single-click'

export const singleClick = { [attribute]: '' }

const refuseRepeat = (event: MouseEvent) => {
  if (event.detail < 2) {
    return
  }

  const path = event.composedPath()

  if ([...document.querySelectorAll(`[${attribute}]`)].some((button) => path.includes(button))) {
    event.preventDefault()

    event.stopImmediatePropagation()
  }
}

const refusedRepeats = Stream.callback<never>(() =>
  Effect.acquireRelease(
    Effect.sync(() => document.addEventListener('click', refuseRepeat, { capture: true })),
    () => Effect.sync(() => document.removeEventListener('click', refuseRepeat, { capture: true })),
  ),
)

export const repeatedClicks = Subscription.make(
  'repeated-clicks',
  Stream.suspend(() => (typeof document === 'undefined' ? Stream.empty : refusedRepeats)),
)
