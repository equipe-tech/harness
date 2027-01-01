import { Schema } from 'effect'

import { reducedMotion } from '../settings/window-appearance.ts'

const viewShare = 0.4

export const PanDirection = Schema.Struct({
  x: Schema.Literals([-1, 0, 1]),
  y: Schema.Literals([-1, 0, 1]),
})

type PanDirection = typeof PanDirection.Type

const bounded = (value: number, limit: number) => Math.max(0, Math.min(limit, value))

export const stagePan = (stage: HTMLElement, signal: AbortSignal) => {
  let target: { readonly left: number; readonly top: number } | undefined

  const settle = () => {
    target = undefined
  }

  for (const event of ['scrollend', 'wheel', 'pointerdown']) {
    stage.addEventListener(event, settle, { passive: true, signal })
  }

  return ({ x, y }: PanDirection) => {
    const from = target ?? { left: stage.scrollLeft, top: stage.scrollTop }

    const next = {
      left: bounded(
        from.left + x * stage.clientWidth * viewShare,
        stage.scrollWidth - stage.clientWidth,
      ),
      top: bounded(
        from.top + y * stage.clientHeight * viewShare,
        stage.scrollHeight - stage.clientHeight,
      ),
    }

    const smooth = !reducedMotion(stage.ownerDocument.documentElement)

    target = smooth ? next : undefined

    stage.scrollTo({ ...next, behavior: smooth ? 'smooth' : 'instant' })
  }
}
