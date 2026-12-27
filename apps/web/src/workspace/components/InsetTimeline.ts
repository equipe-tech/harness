import { InputId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'

import { isAtTimelineEnd } from '../timeline-scroll.ts'

const insetTimeline = (area: HTMLElement, revealPending = false) => {
  const sheet = area.parentElement
  const timeline = sheet?.querySelector<HTMLElement>(':scope > .timeline')

  const follow = timeline && (revealPending || isAtTimelineEnd(timeline))

  const pills = area.querySelector<HTMLElement>(':scope > .composer-pills')?.offsetHeight ?? 0

  sheet?.style.setProperty('--composer-block', `${area.offsetHeight}px`)

  sheet?.style.setProperty('--composer-cover', `${area.offsetHeight - pills}px`)

  if (follow) {
    timeline.scrollTop = timeline.scrollHeight
  }
}

export const InsetTimeline = Mount.make(
  'InsetTimeline',
  { args: { pending: Schema.NullOr(InputId) } },
  (area: HTMLElement, _initial, changes) =>
    typeof ResizeObserver === 'undefined'
      ? Effect.succeed(Component.noop)
      : Effect.gen(function* () {
          const observer = new ResizeObserver(() => insetTimeline(area))

          observer.observe(area)

          yield* Effect.addFinalizer(() => Effect.sync(() => observer.disconnect()))

          yield* Stream.runForEach(changes, ({ pending }) =>
            pending === null ? Effect.void : Effect.sync(() => insetTimeline(area, true)),
          )

          return Component.noop
        }),
)
