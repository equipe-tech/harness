import { reducedMotion } from '../settings/window-appearance.ts'

const catchUpTime = 0.16
const longestFrame = 0.05

const upwardKeys = new Set(['ArrowUp', 'PageUp', 'Home'])

const risen = new WeakMap<Element, number>()

type Motion = { readonly position: number; readonly velocity: number }

export const approach = ({ position, velocity }: Motion, target: number, seconds: number) => {
  const rate = 2 / catchUpTime
  const distance = position - target
  const momentum = velocity + rate * distance
  const decay = Math.exp(-rate * seconds)

  return {
    position: target + (distance + momentum * seconds) * decay,
    velocity: (velocity - rate * momentum * seconds) * decay,
  }
}

const wasMovedUp = (timeline: Element, position: number) => timeline.scrollTop < position - 1

export const isTimelineRising = (timeline: Element) => {
  const position = risen.get(timeline)

  return position !== undefined && !wasMovedUp(timeline, position)
}

export const timelineRise = (timeline: HTMLElement, signal: AbortSignal) => {
  let motion: Motion = { position: 0, velocity: 0 }
  let target = 0
  let written = 0
  let last = 0
  let frame = 0

  const stop = () => {
    cancelAnimationFrame(frame)

    frame = 0

    risen.delete(timeline)
  }

  const step = (now: number) => {
    if (wasMovedUp(timeline, written)) {
      stop()

      return
    }

    const end = Math.min(target, timeline.scrollHeight - timeline.clientHeight)

    if (timeline.scrollTop > written + 1) {
      motion = { ...motion, position: timeline.scrollTop }
    }

    motion = approach(motion, end, Math.min(longestFrame, Math.max(0, now - last) / 1000))

    last = now

    if (Math.abs(end - motion.position) < 0.5) {
      timeline.scrollTop = end

      stop()

      return
    }

    timeline.scrollTop = motion.position

    written = timeline.scrollTop

    risen.set(timeline, written)

    frame = requestAnimationFrame(step)
  }

  const rise = () => {
    target = timeline.scrollHeight - timeline.clientHeight

    if (frame !== 0) {
      return
    }

    written = timeline.scrollTop

    motion = { position: written, velocity: 0 }

    last = performance.now()

    risen.set(timeline, written)

    frame = requestAnimationFrame(step)
  }

  timeline.addEventListener(
    'wheel',
    ({ deltaY }) => {
      if (deltaY < 0) {
        stop()
      }
    },
    { passive: true, signal },
  )

  timeline.addEventListener(
    'pointerdown',
    ({ target: pressed }) => {
      if (pressed === timeline) {
        stop()
      }
    },
    { signal },
  )

  timeline.addEventListener('touchstart', stop, { passive: true, signal })

  timeline.addEventListener(
    'keydown',
    ({ key, shiftKey }) => {
      if (upwardKeys.has(key) || (key === ' ' && shiftKey)) {
        stop()
      }
    },
    { signal },
  )

  signal.addEventListener('abort', stop)

  return {
    stop,
    toEnd: (smooth: boolean) => {
      if (smooth && !reducedMotion(timeline.ownerDocument.documentElement)) {
        rise()

        return
      }

      stop()

      timeline.scrollTop = timeline.scrollHeight
    },
  }
}
