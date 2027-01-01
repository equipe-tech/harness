import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'

import { reducedMotion } from '../../settings/window-appearance.ts'

const growth = { duration: 280, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
const longestLoad = 400

const growthFrames = (shown: HTMLElement, origin: HTMLElement): Array<Keyframe> => {
  const from = origin.getBoundingClientRect()
  const to = shown.getBoundingClientRect()
  const scale = Math.max(from.width / to.width, from.height / to.height)
  const x = from.left + from.width / 2 - (to.left + to.width / 2)
  const y = from.top + from.height / 2 - (to.top + to.height / 2)

  return [
    { opacity: 0, transform: `translate(${x}px, ${y}px) scale(${scale})` },
    { opacity: 1, offset: 0.4 },
    { opacity: 1, transform: 'none' },
  ]
}

const canGrow = (popup: HTMLElement) =>
  typeof popup.animate === 'function' && !reducedMotion(popup.ownerDocument.documentElement)

const growPopup = (popup: HTMLElement, origin: HTMLElement) => {
  const image = popup.querySelector<HTMLImageElement>('.image-dialog-close > img')
  const listening = new AbortController()
  let playing = popup.animate({ opacity: [0, 0] }, longestLoad)

  const grow = () => {
    const shown = image ?? popup

    playing.cancel()

    if (shown.offsetWidth > 0 && shown.offsetHeight > 0) {
      playing = popup.animate(growthFrames(shown, origin), growth)
    }
  }

  if (image === null || (image.complete && image.naturalWidth > 0)) {
    grow()
  } else {
    image.addEventListener('load', grow, { once: true, signal: listening.signal })
  }

  return () => {
    listening.abort()

    playing.cancel()
  }
}

export const GrowFrom = Mount.make(
  'GrowFrom',
  { args: { origin: Schema.String } },
  (popup: HTMLElement, { origin }) =>
    Effect.gen(function* () {
      const source = canGrow(popup) ? popup.ownerDocument.getElementById(origin) : null

      if (source !== null) {
        yield* Effect.acquireRelease(
          Effect.sync(() => growPopup(popup, source)),
          (stop) => Effect.sync(stop),
        )
      }

      return Component.noop
    }),
)
