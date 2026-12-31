import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { anchorFollowEvent, followTimeline, releaseFollowEvent } from '../timeline-follow.ts'
import type { FollowChange } from '../timeline-follow.ts'
import { timelineGlide } from '../timeline-glide.ts'
import { timelineRise } from '../timeline-rise.ts'
import { turnAnchor } from '../timeline-scroll.ts'

const Progress = Schema.Struct({
  sequence: Schema.Number,
  streamed: Schema.Number,
  notice: Schema.NullOr(Schema.String),
})

const JumpToLatestProps = Schema.Struct({ progress: Progress })

const JumpToLatestModel = Schema.Struct({
  following: Schema.Boolean,
  unseen: Schema.Boolean,
  jump: Schema.Number,
})

const JumpToLatestMessage = UiSchema.TaggedEnum({
  PausedFollow: {},
  ResumedFollow: {},
  MissedProgress: {},
  ClickedJump: {},
})

const followMessages = {
  Paused: JumpToLatestMessage.PausedFollow(),
  Resumed: JumpToLatestMessage.ResumedFollow(),
  Missed: JumpToLatestMessage.MissedProgress(),
}

const latestTurnOf = (timeline: HTMLElement) => {
  const node = () =>
    timeline.querySelector<HTMLElement>(':scope > .timeline-content > .turn-latest')

  return {
    turn: () => node()?.dataset['turn'],
    top: () => {
      const turn = node()

      return turn === null ? Number.NEGATIVE_INFINITY : turnAnchor(timeline, turn)
    },
  }
}

const sheetTimeline = (node: HTMLElement | null | undefined): HTMLElement | undefined =>
  node === null || node === undefined
    ? undefined
    : (node.querySelector<HTMLElement>(':scope > .timeline') ?? sheetTimeline(node.parentElement))

export const FollowTimeline = Mount.makeStream(
  'FollowTimeline',
  { args: { jump: Schema.Number, progress: Progress } },
  (control: HTMLElement, initial, changes) =>
    Stream.callback<FollowChange>((queue) =>
      Effect.gen(function* () {
        const timeline = sheetTimeline(control.parentElement)

        if (timeline === undefined || typeof ResizeObserver === 'undefined') {
          return
        }

        const listening = new AbortController()
        const rise = timelineRise(timeline, listening.signal)

        const report = (change: FollowChange) => {
          if (change === 'Paused') {
            rise.stop()
          }

          if (change !== 'Missed') {
            timeline.toggleAttribute('data-following', change === 'Resumed')

            timeline.toggleAttribute('data-paused', change === 'Paused')
          }

          Queue.offerUnsafe(queue, change)
        }

        const follow = followTimeline(timeline, latestTurnOf(timeline), report, rise.toEnd)

        timeline.toggleAttribute('data-following', true)

        const glide = timelineGlide(timeline, listening.signal, rise.stop)

        const resizes = new ResizeObserver((entries) => {
          if (timeline.clientHeight > 0 && !glide.active()) {
            const live = timeline.querySelector('.working-line') !== null

            follow.resized(live && entries.every(({ target }) => target !== timeline))
          }
        })

        const content = timeline.querySelector(':scope > .timeline-content')

        timeline.addEventListener('scroll', follow.scrolled, {
          passive: true,
          signal: listening.signal,
        })

        for (const event of [releaseFollowEvent, anchorFollowEvent]) {
          timeline.addEventListener(event, glide.cancel, { signal: listening.signal })

          timeline.addEventListener(event, rise.stop, { signal: listening.signal })
        }

        timeline.addEventListener(releaseFollowEvent, follow.released, {
          signal: listening.signal,
        })

        timeline.addEventListener(anchorFollowEvent, follow.anchored, {
          signal: listening.signal,
        })

        control.addEventListener('mousedown', (event) => event.preventDefault(), {
          signal: listening.signal,
        })

        resizes.observe(timeline)

        if (content !== null) {
          resizes.observe(content)
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            listening.abort()

            resizes.disconnect()

            timeline.removeAttribute('data-following')

            timeline.removeAttribute('data-paused')
          }),
        )

        let jumped = initial.jump

        yield* Stream.runForEach(changes, ({ jump }) =>
          Effect.sync(() => {
            if (jump === jumped) {
              follow.progressed()

              return
            }

            jumped = jump

            rise.stop()

            const behavior = glide.start(timeline.scrollHeight, () => follow.jumped('instant'))

            follow.jumped(behavior)
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

export const JumpToLatest = Html.component({
  name: 'JumpToLatest',
  props: JumpToLatestProps,
  model: JumpToLatestModel,
  message: JumpToLatestMessage,
}).make({
  init: () => ({ following: true, unseen: false, jump: 0 }),
  update: {
    PausedFollow: ($) => $.evolve({ following: false }),
    ResumedFollow: ($) => $.evolve({ following: true, unseen: false }),
    MissedProgress: ($) => $.evolve({ unseen: true }),
    ClickedJump: ($) => $.evolve({ jump: (jump) => jump + 1 }),
  },
  view: (h, { following, unseen, jump }) =>
    h.div
      .class('jump-latest')
      .attrs({ 'data-open': following ? undefined : '', inert: following ? '' : undefined })
      .onMount(
        FollowTimeline({ jump, progress: h.props.progress }).pipe(
          Mount.map((change) => followMessages[change]),
        ),
      )
      .children(
        h.button
          .class(`jump-latest-button ${buttonClass({ variant: 'secondary', size: 'xs' })}`)
          .attrs({ type: 'button', 'data-unseen': unseen ? '' : undefined })
          .on('click', JumpToLatestMessage.ClickedJump())
          .children(
            icon(h, 'chevronDown'),
            'Jump to latest',
            unseen && h.span.class('visually-hidden').children(', new content'),
            unseen && h.span.class('jump-latest-unseen'),
          ),
      ),
})
