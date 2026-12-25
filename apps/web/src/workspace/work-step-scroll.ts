import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

import { isAtTimelineEnd } from './timeline-scroll.ts'

type Row = Pick<Element, 'isConnected'> & {
  readonly getBoundingClientRect: () => Pick<DOMRect, 'top' | 'bottom'>
}

type StepViewport = EventTarget &
  Pick<Element, 'clientHeight' | 'scrollHeight' | 'scrollTop'> & {
    readonly children: Iterable<Row>
    readonly getBoundingClientRect: () => Pick<DOMRect, 'top'>
  }

const edgesOf = (list: StepViewport, row: Row) => {
  const start = list.getBoundingClientRect().top
  const { top, bottom } = row.getBoundingClientRect()

  return { row, top: top - start, bottom: bottom - start }
}

const placeOf = (list: StepViewport) => ({
  scroll: list.scrollTop,
  rows: Array.from(list.children, (row) => edgesOf(list, row)),
})

const readerScrolledUp = (list: StepViewport, before: ReturnType<typeof placeOf>) => {
  const held = before.rows.findLast(({ row }) => row.isConnected)

  if (held === undefined || before.scroll - list.scrollTop < 1) {
    return false
  }

  const { top, bottom } = edgesOf(list, held.row)

  return Math.min(top - held.top, bottom - held.bottom) >= 1
}

export const followWorkSteps = (
  list: StepViewport,
  observeRows: (changed: () => void) => () => void,
) => {
  let atEnd = isAtTimelineEnd(list)
  let place = placeOf(list)

  const scrolled = () => {
    atEnd = isAtTimelineEnd(list)

    place = placeOf(list)
  }

  list.addEventListener('scroll', scrolled)

  const disconnect = observeRows(() => {
    if (atEnd && !readerScrolledUp(list, place)) {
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
