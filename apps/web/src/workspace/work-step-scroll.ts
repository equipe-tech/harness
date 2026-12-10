import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'

export const FollowWorkSteps = Mount.make('FollowWorkSteps', {}, (list: HTMLOListElement) =>
  typeof MutationObserver === 'undefined'
    ? Effect.succeed(Component.noop)
    : Effect.callback<never>(() => {
        let count = list.childElementCount
        let tail = list.lastElementChild

        const observer = new MutationObserver(() => {
          const previousTail = tail
          const previousCount = count

          count = list.childElementCount

          tail = list.lastElementChild

          if (count <= previousCount || list.children.item(previousCount - 1) !== previousTail) {
            return
          }

          const viewportEnd = list.getBoundingClientRect().top + list.clientTop + list.clientHeight

          if (
            previousTail === null ||
            previousTail.getBoundingClientRect().bottom < viewportEnd + 1
          ) {
            list.scrollTop = list.scrollHeight
          }
        })

        observer.observe(list, { childList: true })

        return Effect.sync(() => observer.disconnect())
      }),
)
