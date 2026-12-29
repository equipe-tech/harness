import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'

const userActs = ['pointerdown', 'wheel', 'keydown'] as const

const appearing = (sheet: HTMLElement, target: string) =>
  Effect.callback<HTMLElement | null>((resume) => {
    const page = sheet.ownerDocument
    const observer = new MutationObserver(() => look())

    const stop = () => {
      observer.disconnect()

      for (const type of userActs) {
        page.removeEventListener(type, leave, { capture: true })
      }
    }

    const leave = () => {
      stop()

      resume(Effect.succeed(null))
    }

    const look = () => {
      const element = sheet.querySelector<HTMLElement>(`#${CSS.escape(target)}`)

      if (element !== null) {
        stop()

        resume(Effect.succeed(element))
      }
    }

    for (const type of userActs) {
      page.addEventListener(type, leave, { capture: true, passive: true })
    }

    observer.observe(sheet, { childList: true, subtree: true })

    look()

    return Effect.sync(stop)
  })

const focusable = 'input:enabled, button:enabled:not([tabindex="-1"])'

const focusSetting = (element: HTMLElement, row: Element | null) => {
  const control = element.matches(focusable) ? element : row?.querySelector<HTMLElement>(focusable)

  if (control) {
    control.focus({ preventScroll: true })
  } else {
    element.tabIndex = -1

    element.focus({ preventScroll: true })
  }
}

export const RevealSetting = Mount.make(
  'RevealSetting',
  { args: { target: Schema.String } },
  (marker: HTMLElement, { target }) =>
    Effect.gen(function* () {
      const sheet = marker.parentElement

      if (sheet === null || typeof MutationObserver === 'undefined') {
        return Component.noop
      }

      const element = yield* appearing(sheet, target)

      if (element === null) {
        return Component.noop
      }

      const row = element.closest('.settings-row')
      const place = row ?? element.closest('.settings-section') ?? element

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          place.setAttribute('data-found', '')

          place.scrollIntoView({ block: row === null ? 'start' : 'center' })

          focusSetting(element, row)
        }),
        () => Effect.sync(() => place.removeAttribute('data-found')),
      )

      return Component.noop
    }),
)
