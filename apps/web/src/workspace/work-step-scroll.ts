import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

import { isAtTimelineEnd } from './timeline-scroll.ts'

type Row = Pick<Element, 'isConnected'> & {
  readonly getBoundingClientRect: () => Pick<DOMRect, 'bottom'>
}

type StepViewport = EventTarget &
  Pick<Element, 'clientHeight' | 'scrollHeight' | 'scrollTop'> & {
    readonly children: Iterable<Row>
    readonly getBoundingClientRect: () => Pick<DOMRect, 'top'>
  }

const belowEnd = (list: StepViewport, row: Row) =>
  row.getBoundingClientRect().bottom - list.getBoundingClientRect().top - list.clientHeight

const endPlace = (list: StepViewport) =>
  isAtTimelineEnd(list)
    ? {
        scroll: list.scrollTop,
        rows: Array.from(list.children, (row) => ({ row, below: belowEnd(list, row) })),
      }
    : undefined

const readerScrolledUp = (
  list: StepViewport,
  { scroll, rows }: NonNullable<ReturnType<typeof endPlace>>,
) => {
  const held = rows.findLast(({ row }) => row.isConnected)

  return (
    held !== undefined && scroll - list.scrollTop >= 1 && belowEnd(list, held.row) - held.below >= 1
  )
}

export const followWorkSteps = (
  list: StepViewport,
  observeRows: (changed: () => void) => () => void,
) => {
  let place = endPlace(list)

  const scrolled = () => {
    place = endPlace(list)
  }

  list.addEventListener('scroll', scrolled)

  const disconnect = observeRows(() => {
    if (place !== undefined && !readerScrolledUp(list, place)) {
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
