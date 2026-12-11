import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { releaseFollow } from '../timeline-follow.ts'
import { isNearTimelineEnd } from '../timeline-scroll.ts'
import { jumpBehavior, turnScrollTarget } from './Conversation.ts'

const Jump = Schema.Struct({ turn: Schema.Number, count: Schema.Number })

const TurnNavigatorProps = Schema.Struct({
  turns: Schema.Array(
    Schema.Struct({
      sequence: Schema.Number,
      prompt: Schema.String,
      reply: Schema.NullOr(Schema.String),
    }),
  ),
})

const TurnNavigatorModel = Schema.Struct({
  active: Schema.NullOr(Schema.Number),
  jump: Schema.NullOr(Jump),
})

const TurnNavigatorMessage = UiSchema.TaggedEnum({
  ReachedTurn: { turn: Schema.Number },
  ClickedTurn: { turn: Schema.Number },
})

const readingLine = 1 / 3

const jumpToTurn = (timeline: HTMLElement, turn: number) => {
  const top = turnScrollTarget(timeline, turn)

  if (top === undefined) {
    return
  }

  const { scrollHeight, clientHeight } = timeline

  if (!isNearTimelineEnd({ scrollHeight, clientHeight, scrollTop: top })) {
    releaseFollow(timeline)
  }

  timeline.scrollTo({ top, behavior: jumpBehavior() })
}

const activeTurn = (timeline: HTMLElement) => {
  const line = timeline.getBoundingClientRect().top + timeline.clientHeight * readingLine
  const turns = [...timeline.querySelectorAll<HTMLElement>('[data-turn]')]
  const turn = turns.findLast((node) => node.getBoundingClientRect().top <= line) ?? turns[0]

  return turn === undefined ? undefined : Number(turn.dataset['turn'])
}

export const TrackTurns = Mount.makeStream(
  'TrackTurns',
  { args: { turns: Schema.Number, jump: Schema.NullOr(Jump) } },
  (rail: HTMLElement, _initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        const timeline = rail.parentElement?.querySelector<HTMLElement>(':scope > .timeline')

        if (timeline === null || timeline === undefined) {
          return
        }

        const report = () => {
          const turn = activeTurn(timeline)

          if (turn !== undefined) {
            Queue.offerUnsafe(queue, turn)
          }
        }

        const listening = new AbortController()

        timeline.addEventListener('scroll', report, { passive: true, signal: listening.signal })

        const content = timeline.querySelector(':scope > .timeline-content')
        const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report)

        if (content !== null) {
          resizes?.observe(content)
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            listening.abort()

            resizes?.disconnect()
          }),
        )

        let jumped = 0

        yield* Stream.runForEach(changes, ({ jump }) =>
          Effect.sync(() => {
            if (jump !== null && jump.count !== jumped) {
              jumped = jump.count

              jumpToTurn(timeline, jump.turn)
            }

            report()
          }),
        ).pipe(Effect.forkScoped)
      }),
    ).pipe(Stream.changes),
)

export const TurnNavigator = Html.component({
  name: 'TurnNavigator',
  props: TurnNavigatorProps,
  model: TurnNavigatorModel,
  message: TurnNavigatorMessage,
}).make({
  init: () => ({ active: null, jump: null }),
  update: {
    ReachedTurn: ($, { turn }) => $.evolve({ active: turn }),
    ClickedTurn: ($, { turn }) =>
      $.evolve({
        active: turn,
        jump: (jump) => ({ turn, count: (jump?.count ?? 0) + 1 }),
      }),
  },
  view: (h, model) => {
    const { turns } = h.props
    const active = model.active ?? turns.at(-1)?.sequence

    return h.nav
      .class('turn-navigator')
      .attr('aria-label', 'Turns')
      .onMount(
        TrackTurns({ turns: turns.length, jump: model.jump }).pipe(
          Mount.map((turn) => TurnNavigatorMessage.ReachedTurn({ turn })),
        ),
      )
      .children(
        turns.map(({ sequence, prompt, reply }) =>
          h.button
            .key(String(sequence))
            .class('turn-dash')
            .attrs({
              type: 'button',
              'aria-label': prompt,
              'aria-current': sequence === active ? 'true' : undefined,
            })
            .on('click', TurnNavigatorMessage.ClickedTurn({ turn: sequence }))
            .children(
              h.span.class('turn-mark'),
              h.span
                .class('turn-preview')
                .attr('aria-hidden', 'true')
                .children(
                  h.span.class('turn-prompt').children(prompt),
                  reply !== null && h.span.class('turn-reply').children(reply),
                ),
            ),
        ),
      )
  },
})
