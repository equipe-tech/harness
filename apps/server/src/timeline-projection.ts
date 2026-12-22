import type { ThreadEvent } from '@harness/contracts/thread-event'

import { latestRunBoundary } from './run-boundary.ts'
import { emptySeal, projectTimeline } from './timeline.ts'
import type { TimelineSeal } from './timeline.ts'

type HeldSeal = { readonly last: ThreadEvent; readonly seal: TimelineSeal }

export const makeTimelineProjection = () => {
  const held = new WeakMap<ThreadEvent, HeldSeal>()

  const resume = (history: ReadonlyArray<ThreadEvent>, first: ThreadEvent) => {
    const { last, seal } = held.get(first) ?? {}

    if (seal && history[seal.index - 1] === last) {
      const boundary = latestRunBoundary(history, seal)

      if (boundary) {
        return { seal, boundary }
      }
    }

    return { seal: emptySeal, boundary: latestRunBoundary(history, emptySeal) }
  }

  return (history: ReadonlyArray<ThreadEvent>) => {
    const [first] = history

    if (first === undefined) {
      return projectTimeline(history).work
    }

    const { seal, boundary } = resume(history, first)
    const { work, sealed } = projectTimeline(history, seal, boundary)
    const last = history[sealed.index - 1]

    if (last === undefined) {
      held.delete(first)
    } else {
      held.set(first, { last, seal: sealed })
    }

    return work
  }
}
