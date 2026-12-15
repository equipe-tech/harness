import { Effect, Function, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { releaseFollow } from '../timeline-follow.ts'
import { timelineGlide } from '../timeline-glide.ts'
import { isNearTimelineEnd } from '../timeline-scroll.ts'
import { turnScrollTarget } from './Conversation.ts'
import { HistoryWindow, renderedTurnsEvent, revealTurnEvent } from './HistoryWindow.ts'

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

const turnIndices = Function.memoize(
  (turns: typeof TurnNavigatorProps.Type.turns) =>
    new Map(turns.map(({ sequence }, index) => [sequence, index])),
)

const trackTurnJumps = (timeline: HTMLElement, signal: AbortSignal) => {
  let waiting: number | undefined

  const glide = timelineGlide(timeline, signal, () => {
    waiting = undefined
  })

  const start = () => {
    if (waiting === undefined) {
      return
    }

    const top = turnScrollTarget(timeline, waiting)

    if (top === undefined) {
      return
    }

    const { scrollHeight, clientHeight } = timeline

    if (!isNearTimelineEnd({ scrollHeight, clientHeight, scrollTop: top })) {
      releaseFollow(timeline)
    }

    const turn = waiting

    const behavior = glide.start(top, () => {
      const measured = turnScrollTarget(timeline, turn)

      if (measured !== undefined) {
        timeline.scrollTo({ top: measured, behavior: 'instant' })
      }
    })

    waiting = undefined

    timeline.scrollTo({ top, behavior })
  }

  timeline.addEventListener(renderedTurnsEvent, start, { signal })

  return (turn: number) => {
    glide.cancel()

    waiting = turn

    timeline.dispatchEvent(new CustomEvent(revealTurnEvent, { detail: turn }))

    start()
  }
}

const activeTurn = (timeline: HTMLElement) => {
  const line = timeline.getBoundingClientRect().top + timeline.clientHeight * readingLine
  const turns = [...timeline.querySelectorAll<HTMLElement>('[data-turn], [data-continued]')]
  const turn = turns.findLast((node) => node.getBoundingClientRect().top <= line) ?? turns[0]

  return turn === undefined ? undefined : Number(turn.dataset['turn'] ?? turn.dataset['continued'])
}

const railTimeline = (rail: HTMLElement) =>
  rail.closest?.('.turn-navigator')?.parentElement?.querySelector<HTMLElement>(':scope > .timeline')

export const TrackTurns = Mount.makeStream(
  'TrackTurns',
  { args: { turns: Schema.Number, jump: Schema.NullOr(Jump) } },
  (rail: HTMLElement, initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        const timeline = railTimeline(rail)

        if (timeline === null || timeline === undefined) {
          return
        }

        const report = () => {
          const turn = activeTurn(timeline)

          if (turn !== undefined) {
            Queue.offerUnsafe(queue, turn)
          }
        }

        let scrollFrame: number | undefined

        const onScroll = () => {
          if (typeof requestAnimationFrame !== 'function') {
            report()

            return
          }

          if (scrollFrame !== undefined) {
            return
          }

          scrollFrame = requestAnimationFrame(() => {
            scrollFrame = undefined

            report()
          })
        }

        const listening = new AbortController()
        const jumpToTurn = trackTurnJumps(timeline, listening.signal)

        timeline.addEventListener('scroll', onScroll, { passive: true, signal: listening.signal })

        timeline.addEventListener(renderedTurnsEvent, report, { signal: listening.signal })

        const content = timeline.querySelector(':scope > .timeline-content')
        const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report)

        if (content !== null) {
          resizes?.observe(content)
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (scrollFrame !== undefined && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(scrollFrame)
            }

            listening.abort()

            resizes?.disconnect()
          }),
        )

        let jumped = initial.jump?.count ?? 0

        yield* Stream.runForEach(changes, ({ jump }) =>
          Effect.sync(() => {
            if (jump !== null && jump.count !== jumped) {
              jumped = jump.count

              jumpToTurn(jump.turn)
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

    const nav = h.nav.class('turn-navigator').attr('aria-label', 'Turns')

    const track = TrackTurns({ turns: turns.length, jump: model.jump }).pipe(
      Mount.map((turn) => TurnNavigatorMessage.ReachedTurn({ turn })),
    )

    const dash = ({ sequence, prompt, reply }: (typeof turns)[number]) =>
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
        )

    if (turns.length <= 180) {
      return nav.onMount(track).children(turns.map(dash))
    }

    return HistoryWindow(h, {
      props: { kind: 'Rail', count: turns.length, active: turnIndices(turns).get(active ?? -1) },
      view: ({ list, indices }) =>
        list(nav).children(
          h.span.attr('hidden', '').onMount(track),
          indices.map((index) => {
            const turn = turns[index]

            return turn !== undefined && dash(turn)
          }),
        ),
    })
  },
})
