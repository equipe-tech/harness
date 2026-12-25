import type { Schedule } from './startup-deadline.ts'

export const manualSchedule = () => {
  const timers = new Set<{ readonly at: number; readonly run: () => void }>()
  let now = 0

  const schedule: Schedule = (run, delayMs) => {
    const timer = { at: now + delayMs, run }

    timers.add(timer)

    return () => timers.delete(timer)
  }

  return {
    schedule,
    advance: (delayMs: number) => {
      now += delayMs

      for (const timer of timers) {
        if (timer.at <= now) {
          timers.delete(timer)

          timer.run()
        }
      }
    },
  }
}
