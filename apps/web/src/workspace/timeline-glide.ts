const cancelGlideEvent = 'harness:cancel-timeline-glide'

export const cancelTimelineGlide = (timeline: EventTarget) => {
  if ('dispatchEvent' in timeline) {
    timeline.dispatchEvent(new Event(cancelGlideEvent))
  }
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

export const timelineGlide = (
  timeline: HTMLElement,
  signal: AbortSignal,
  onCancel?: () => void,
) => {
  let pending: { readonly from: number; readonly finish: () => void } | undefined

  const cancel = () => {
    pending = undefined

    onCancel?.()
  }

  const settled = () => {
    if (pending !== undefined && timeline.scrollTop !== pending.from) {
      const { finish } = pending

      pending = undefined

      finish()
    }
  }

  timeline.addEventListener('scrollend', settled, { signal })

  onTimelineNavigation(timeline, signal, cancel)

  return {
    active: () => pending !== undefined,
    cancel,
    start: (top: number, finish: () => void): ScrollBehavior => {
      cancelTimelineGlide(timeline)

      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return 'instant'
      }

      const { scrollTop, scrollHeight, clientHeight } = timeline
      const target = Math.max(0, Math.min(top, scrollHeight - clientHeight))

      if (
        Math.abs(target - scrollTop) > 1 &&
        'onscrollend' in timeline &&
        timeline.querySelector('[data-history-window]') !== null
      ) {
        pending = { from: scrollTop, finish }
      }

      return 'smooth'
    },
  }
}
