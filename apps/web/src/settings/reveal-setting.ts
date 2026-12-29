import { Effect, Schema } from 'effect'
import { Component, Mount } from 'effect/ui'

const userActs = ['pointerdown', 'wheel', 'keydown'] as const

const appearing = (sheet: HTMLElement, selector: string) =>
  Effect.callback<HTMLElement | null>((resume) => {
    const page = sheet.ownerDocument
    const observer = new MutationObserver(() => look())
    const start = sheet.scrollTop

    const stop = () => {
      observer.disconnect()

      for (const type of userActs) {
        page.removeEventListener(type, leave, { capture: true })
      }

      sheet.removeEventListener('scroll', scrolled)
    }

    const leave = () => {
      stop()

      resume(Effect.succeed(null))
    }

    const scrolled = () => {
      if (sheet.scrollTop !== start) {
        leave()
      }
    }

    const look = () => {
      const element = sheet.querySelector<HTMLElement>(selector)

      if (element !== null) {
        stop()

        resume(Effect.succeed(element))
      }
    }

    for (const type of userActs) {
      page.addEventListener(type, leave, { capture: true, passive: true })
    }

    sheet.addEventListener('scroll', scrolled, { passive: true })

    observer.observe(sheet, { childList: true, subtree: true })

    look()

    return Effect.sync(stop)
  })

const focusable = 'input:enabled, button:enabled:not([tabindex="-1"])'

const settingControl = (element: HTMLElement, place: Element, row: Element | null) => {
  if (element.matches(focusable)) {
    return element
  }

  const named = place.querySelector<HTMLElement>(`[aria-labelledby~="${CSS.escape(element.id)}"]`)

  if (named?.matches(focusable)) {
    return named
  }

  return (named ?? row)?.querySelector<HTMLElement>(focusable)
}

const focusHeading = (heading: HTMLElement) => {
  heading.tabIndex = -1

  heading.focus({ preventScroll: true })
}

export const RevealSetting = Mount.make(
  'RevealSetting',
  { args: { target: Schema.NullOr(Schema.String) } },
  (marker: HTMLElement, { target }) =>
    Effect.gen(function* () {
      const sheet = marker.parentElement

      if (sheet === null || typeof MutationObserver === 'undefined') {
        return Component.noop
      }

      const element = yield* appearing(
        sheet,
        target === null ? '.settings-title' : `#${CSS.escape(target)}`,
      )

      if (element === null) {
        return Component.noop
      }

      if (target === null) {
        sheet.scrollTop = 0

        focusHeading(element)

        return Component.noop
      }

      const row = element.closest('.settings-row')
      const place = row ?? element.closest('.settings-section') ?? element

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          place.setAttribute('data-found', '')

          place.scrollIntoView({ block: row === null ? 'start' : 'center' })

          const control = settingControl(element, place, row)

          if (control) {
            control.focus({ preventScroll: true })
          } else {
            focusHeading(element)
          }
        }),
        () => Effect.sync(() => place.removeAttribute('data-found')),
      )

      return Component.noop
    }),
)
