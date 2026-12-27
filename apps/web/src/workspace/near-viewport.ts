import { Effect } from 'effect'

export const nearViewport = (host: HTMLElement) =>
  Effect.callback<void>((resume) => {
    if (typeof IntersectionObserver === 'undefined') {
      return resume(Effect.void)
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect()

          resume(Effect.void)
        }
      },
      { rootMargin: '400px' },
    )

    observer.observe(host)

    return Effect.sync(() => observer.disconnect())
  })
