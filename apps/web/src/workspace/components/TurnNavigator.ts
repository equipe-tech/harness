import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

const Jump = Schema.Struct({ turn: Schema.Number, count: Schema.Number })

export const TurnNavigatorProps = Schema.Struct({
  turns: Schema.Array(
    Schema.Struct({
      sequence: Schema.Number,
      prompt: Schema.String,
      reply: Schema.NullOr(Schema.String),
    }),
  ),
})

export const TurnNavigatorModel = Schema.Struct({
  active: Schema.NullOr(Schema.Number),
  jump: Schema.NullOr(Jump),
})

export const TurnNavigatorMessage = UiSchema.TaggedEnum({
  ReachedTurn: { turn: Schema.Number },
  ClickedTurn: { turn: Schema.Number },
})

const readingLine = 1 / 3

const activeTurn = (timeline: HTMLElement) => {
  const line = timeline.getBoundingClientRect().top + timeline.clientHeight * readingLine
  const turns = [...timeline.querySelectorAll<HTMLElement>('[data-turn]')]
  const turn = turns.findLast((node) => node.getBoundingClientRect().top <= line) ?? turns[0]

  return turn === undefined ? undefined : Number(turn.dataset['turn'])
}

const scrollToTurn = (timeline: HTMLElement, sequence: number) => {
  const turn = timeline.querySelector<HTMLElement>(`[data-turn="${sequence}"]`)

  if (turn !== null) {
    const offset = turn.getBoundingClientRect().top - timeline.getBoundingClientRect().top
    const margin = Number.parseFloat(getComputedStyle(turn).scrollMarginBlockStart) || 0
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches

    timeline.scrollTo({
      top: timeline.scrollTop + offset - margin,
      behavior: still ? 'instant' : 'smooth',
    })
  }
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

        yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

        let jumped = 0

        yield* Stream.runForEach(changes, ({ jump }) =>
          Effect.sync(() => {
            if (jump !== null && jump.count !== jumped) {
              jumped = jump.count

              scrollToTurn(timeline, jump.turn)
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
