export const timelineGlide = (timeline: HTMLElement, signal: AbortSignal) => {
  let pending: { readonly from: number; readonly finish: () => void } | undefined

  const cancel = () => {
    pending = undefined
  }

  const settled = () => {
    if (pending !== undefined && timeline.scrollTop !== pending.from) {
      const { finish } = pending

      cancel()

      finish()
    }
  }

  timeline.addEventListener('scrollend', settled, { signal })

  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    timeline.parentElement?.addEventListener(event, cancel, { passive: true, signal })
  }

  return {
    active: () => pending !== undefined,
    cancel,
    start: (top: number, finish: () => void): ScrollBehavior => {
      cancel()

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
