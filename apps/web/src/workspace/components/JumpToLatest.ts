import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { followsTimeline, isNearTimelineEnd } from '../timeline-scroll.ts'
import { jumpBehavior } from './Conversation.ts'

const Progress = Schema.Struct({ sequence: Schema.Number, streamed: Schema.Number })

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

type FollowChange = 'Paused' | 'Resumed' | 'Missed'

const followMessages = {
  Paused: JumpToLatestMessage.PausedFollow(),
  Resumed: JumpToLatestMessage.ResumedFollow(),
  Missed: JumpToLatestMessage.MissedProgress(),
}

const latestTurnOf = (timeline: HTMLElement) =>
  timeline.querySelector<HTMLElement>(':scope > .timeline-content > .turn-latest')?.dataset['turn']

type Follow = {
  measured: boolean
  following: boolean
  missed: boolean
  top: number
  turn: string | undefined
}

const followTimeline = (timeline: HTMLElement, report: (change: FollowChange) => void) => {
  const follow: Follow = {
    measured: false,
    following: true,
    missed: false,
    top: 0,
    turn: undefined,
  }

  const settle = (following: boolean) => {
    follow.top = timeline.scrollTop

    if (follow.following !== following) {
      follow.following = following
      follow.missed = false

      report(following ? 'Resumed' : 'Paused')
    }
  }

  return {
    scrolled: () => {
      if (follow.measured) {
        settle(followsTimeline(follow.following, follow.top, timeline))
      }
    },
    resized: () => {
      const turn = latestTurnOf(timeline)

      if (follow.measured && turn === follow.turn) {
        if (follow.following) {
          timeline.scrollTop = timeline.scrollHeight
        }

        return
      }

      follow.measured = true
      follow.turn = turn

      settle(isNearTimelineEnd(timeline))
    },
    jumped: () => {
      follow.following = true
      follow.missed = false

      timeline.scrollTo({ top: timeline.scrollHeight, behavior: jumpBehavior() })
    },
    progressed: () => {
      if (follow.measured && !follow.following && !follow.missed) {
        follow.missed = true

        report('Missed')
      }
    },
  }
}

export const FollowTimeline = Mount.makeStream(
  'FollowTimeline',
  { args: { jump: Schema.Number, progress: Progress } },
  (overlay: HTMLElement, initial, changes) =>
    Stream.callback<FollowChange>((queue) =>
      Effect.gen(function* () {
        const timeline = overlay.parentElement?.querySelector<HTMLElement>(':scope > .timeline')

        if (timeline === null || timeline === undefined || typeof ResizeObserver === 'undefined') {
          return
        }

        const follow = followTimeline(timeline, (change) => Queue.offerUnsafe(queue, change))
        const listening = new AbortController()
        const resizes = new ResizeObserver(follow.resized)
        const content = timeline.querySelector(':scope > .timeline-content')

        timeline.addEventListener('scroll', follow.scrolled, {
          passive: true,
          signal: listening.signal,
        })

        overlay.addEventListener('mousedown', (event) => event.preventDefault(), {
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

            follow.jumped()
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
    ClickedJump: ($) => $.evolve({ following: true, unseen: false, jump: (jump) => jump + 1 }),
  },
  view: (h, { following, unseen, jump }) =>
    h.div
      .class('jump-latest')
      .onMount(
        FollowTimeline({ jump, progress: h.props.progress }).pipe(
          Mount.map((change) => followMessages[change]),
        ),
      )
      .children(
        !following &&
          h.button
            .class(`jump-latest-button ${buttonClass({ variant: 'secondary', size: 'xs' })}`)
            .attrs({ type: 'button', 'data-unseen': unseen ? '' : undefined })
            .on('click', JumpToLatestMessage.ClickedJump())
            .children(
              icon(h, 'chevronDown'),
              'Jump to latest',
              unseen && h.span.class('jump-latest-unseen'),
            ),
      ),
})
