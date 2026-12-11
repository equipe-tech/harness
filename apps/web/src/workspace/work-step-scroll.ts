import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

import { isAtTimelineEnd } from './timeline-scroll.ts'

type StepViewport = EventTarget & Pick<Element, 'clientHeight' | 'scrollHeight' | 'scrollTop'>

export const followWorkSteps = (
  list: StepViewport,
  observeRows: (changed: () => void) => () => void,
) => {
  let atEnd = isAtTimelineEnd(list)

  const scrolled = () => {
    atEnd = isAtTimelineEnd(list)
  }

  list.addEventListener('scroll', scrolled)

  const disconnect = observeRows(() => {
    if (atEnd) {
      list.scrollTop = list.scrollHeight - list.clientHeight
    }

    scrolled()
  })

  return () => {
    disconnect()

    list.removeEventListener('scroll', scrolled)
  }
}

export const FollowWorkSteps = Mount.make('FollowWorkSteps', {}, (list: HTMLOListElement) =>
  typeof MutationObserver === 'undefined'
    ? Effect.succeed(Component.noop)
    : Effect.callback<never>(() => {
        const detach = followWorkSteps(list, (changed) => {
          const observer = new MutationObserver(changed)

          observer.observe(list, { childList: true })

          return () => observer.disconnect()
        })

        return Effect.sync(detach)
      }),
)
