import { reducedMotion } from '../settings/window-appearance.ts'

const cancelGlideEvent = 'harness:cancel-timeline-glide'
const navigatingAttribute = 'data-navigating'

export const cancelTimelineGlide = (timeline: EventTarget) => {
  timeline.dispatchEvent(new Event(cancelGlideEvent))
}

export const onTimelineNavigation = (
  timeline: HTMLElement,
  signal: AbortSignal,
  cancel: () => void,
) => {
  timeline.addEventListener(cancelGlideEvent, cancel, { signal })

  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    timeline.parentElement?.addEventListener(event, cancel, { passive: true, signal })
  }
}

export const isTimelineNavigating = (timeline: Element) =>
  timeline.hasAttribute(navigatingAttribute)

export const timelineGlide = (
  timeline: HTMLElement,
  signal: AbortSignal,
  onCancel?: () => void,
) => {
  let pending: { readonly from: number; readonly finish: (() => void) | undefined } | undefined

  const end = () => {
    if (pending !== undefined) {
      pending = undefined

      timeline.removeAttribute(navigatingAttribute)
    }
  }

  const cancel = () => {
    end()

    onCancel?.()
  }

  const settled = () => {
    if (pending !== undefined && timeline.scrollTop !== pending.from) {
      const { finish } = pending

      end()

      finish?.()
    }
  }

  timeline.addEventListener('scrollend', settled, { signal })

  signal.addEventListener('abort', end)

  onTimelineNavigation(timeline, signal, cancel)

  return {
    active: () => pending?.finish !== undefined,
    cancel,
    start: (top: number, finish: () => void): ScrollBehavior => {
      cancelTimelineGlide(timeline)

      if (reducedMotion(timeline.ownerDocument.documentElement)) {
        return 'instant'
      }

      const { scrollTop, scrollHeight, clientHeight } = timeline
      const target = Math.max(0, Math.min(top, scrollHeight - clientHeight))

      if (Math.abs(target - scrollTop) > 1 && 'onscrollend' in timeline) {
        const measuring = timeline.querySelector('[data-history-window]') !== null

        pending = { from: scrollTop, finish: measuring ? finish : undefined }

        timeline.toggleAttribute(navigatingAttribute, true)
      }

      return 'smooth'
    },
  }
}
