export type Schedule = (run: () => void, delayMs: number) => () => void

export const schedule: Schedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs)

  return () => clearTimeout(timer)
}

const startupMs = 45_000
const serviceMs = 660_000

export const startupDeadline = (expired: () => void, scheduled: Schedule = schedule) => {
  let cancel: (() => void) | undefined
  let updating = false

  const wait = (delayMs: number) => {
    cancel?.()

    cancel = scheduled(expired, delayMs)
  }

  return {
    start: () => wait(startupMs),
    waitForService: () => wait(serviceMs),
    update: (started: boolean) => {
      updating = started

      if (started) {
        cancel?.()
      } else {
        wait(startupMs)
      }
    },
    updating: () => updating,
    end: () => {
      updating = false

      cancel?.()
    },
  }
}
