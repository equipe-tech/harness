import { Effect, Equal, Function, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { releaseFollow } from '../timeline-follow.ts'
import { isTimelineNavigating, timelineGlide } from '../timeline-glide.ts'
import { isNearTimelineEnd, turnScrollTarget } from '../timeline-scroll.ts'
import { markCount, markOfTurn, turnAtOffset } from '../turn-rail.ts'
import { renderedTurnsEvent, revealTurnEvent } from './HistoryWindow.ts'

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

const TurnsInView = Schema.Struct({
  active: Schema.Number,
  first: Schema.Number,
  last: Schema.Number,
})

const TurnNavigatorModel = Schema.Struct({
  inView: Schema.NullOr(TurnsInView),
  pointed: Schema.NullOr(Schema.Number),
  selected: Schema.NullOr(Schema.Number),
  jumping: Schema.Boolean,
  height: Schema.Number,
  jump: Schema.NullOr(Jump),
})

export const TurnNavigatorMessage = UiSchema.TaggedEnum({
  ReachedTurns: { inView: TurnsInView },
  SettledTimeline: {},
  ResizedRail: { height: Schema.Number },
  PointedRail: { offset: Schema.NullOr(Schema.Number) },
  ClickedRail: { offset: Schema.NullOr(Schema.Number) },
  MovedSelection: { by: Schema.Number },
  ClearedSelection: {},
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

const contentPadding = (timeline: HTMLElement) => {
  const content = timeline.querySelector(':scope > .timeline-content')

  if (content === null) {
    return { start: 0, end: 0 }
  }

  const { paddingTop, paddingBottom } = getComputedStyle(content)

  return { start: Number.parseFloat(paddingTop) || 0, end: Number.parseFloat(paddingBottom) || 0 }
}

const turnsInView = (timeline: HTMLElement): typeof TurnsInView.Type | undefined => {
  const { top } = timeline.getBoundingClientRect()
  const { start, end } = contentPadding(timeline)

  const turns = [...timeline.querySelectorAll<HTMLElement>('[data-turn], [data-continued]')].map(
    (node) => ({
      turn: Number(node.dataset['turn'] ?? node.dataset['continued']),
      top: node.getBoundingClientRect().top - top,
      bottom: node.getBoundingClientRect().bottom - top,
    }),
  )

  const [earliest] = turns

  if (earliest === undefined) {
    return undefined
  }

  const line = timeline.clientHeight * readingLine
  const active = (turns.findLast((turn) => turn.top <= line) ?? earliest).turn

  const visible = turns.filter(
    (turn) => turn.bottom > start && turn.top < timeline.clientHeight - end,
  )

  return {
    active,
    first: visible[0]?.turn ?? active,
    last: visible.at(-1)?.turn ?? active,
  }
}

const railTimeline = (rail: HTMLElement) =>
  rail.closest?.('.turn-navigator')?.parentElement?.querySelector<HTMLElement>(':scope > .timeline')

export const TrackTurns = Mount.makeStream(
  'TrackTurns',
  { args: { turns: Schema.Number, jump: Schema.NullOr(Jump) } },
  (rail: HTMLElement, initial, changes) =>
    Stream.callback<typeof TurnNavigatorMessage.Type>((queue) =>
      Effect.gen(function* () {
        const timeline = railTimeline(rail)

        if (timeline === null || timeline === undefined) {
          return
        }

        const report = () => {
          const inView = turnsInView(timeline)

          if (inView !== undefined) {
            Queue.offerUnsafe(queue, TurnNavigatorMessage.ReachedTurns({ inView }))
          }
        }

        let reportFrame: number | undefined

        const scheduleReport = () => {
          if (typeof requestAnimationFrame !== 'function') {
            report()

            return
          }

          if (reportFrame !== undefined) {
            return
          }

          reportFrame = requestAnimationFrame(() => {
            reportFrame = undefined

            report()
          })
        }

        const listening = new AbortController()
        const jumpToTurn = trackTurnJumps(timeline, listening.signal)

        timeline.addEventListener('scroll', scheduleReport, {
          passive: true,
          signal: listening.signal,
        })

        timeline.addEventListener(
          'scrollend',
          () => {
            if (!isTimelineNavigating(timeline)) {
              report()

              Queue.offerUnsafe(queue, TurnNavigatorMessage.SettledTimeline())
            }
          },
          { signal: listening.signal },
        )

        timeline.addEventListener(renderedTurnsEvent, scheduleReport, { signal: listening.signal })

        const content = timeline.querySelector(':scope > .timeline-content')

        const resizes =
          typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleReport)

        resizes?.observe(timeline)

        if (content !== null) {
          resizes?.observe(content, { box: 'border-box' })
        }

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (reportFrame !== undefined && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(reportFrame)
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

            scheduleReport()
          }),
        ).pipe(Effect.forkScoped)
      }),
    ).pipe(
      Stream.changesWith(
        (previous, next) => next._tag === 'ReachedTurns' && Equal.equals(previous, next),
      ),
    ),
)

export const TrackRail = Mount.makeStream('TrackRail', {}, (rail: HTMLElement) =>
  Stream.callback<typeof TurnNavigatorMessage.Type>((queue) =>
    Effect.gen(function* () {
      const nav = rail.parentElement

      if (nav === null) {
        return
      }

      const listening = new AbortController()
      const { signal } = listening

      const offsetOf = ({ clientY }: MouseEvent) => {
        const { top, height } = rail.getBoundingClientRect()

        return height === 0 ? null : (clientY - top) / height
      }

      const point = (event: PointerEvent) => {
        if (event.buttons === 0) {
          Queue.offerUnsafe(queue, TurnNavigatorMessage.PointedRail({ offset: offsetOf(event) }))
        }
      }

      rail.addEventListener('pointermove', point, { passive: true, signal })

      rail.addEventListener(
        'pointerleave',
        () => Queue.offerUnsafe(queue, TurnNavigatorMessage.PointedRail({ offset: null })),
        { signal },
      )

      rail.addEventListener(
        'click',
        (event) => {
          const offset = event.detail === 0 ? null : offsetOf(event)

          Queue.offerUnsafe(queue, TurnNavigatorMessage.ClickedRail({ offset }))
        },
        { signal },
      )

      const resizes = new ResizeObserver(() =>
        Queue.offerUnsafe(queue, TurnNavigatorMessage.ResizedRail({ height: nav.clientHeight })),
      )

      resizes.observe(nav)

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          listening.abort()

          resizes.disconnect()
        }),
      )
    }),
  ),
)

const selectionSteps = new Map([
  ['ArrowDown', 1],
  ['ArrowRight', 1],
  ['ArrowUp', -1],
  ['ArrowLeft', -1],
  ['PageDown', 10],
  ['PageUp', -10],
  ['Home', -Infinity],
  ['End', Infinity],
])

const railKey = ({ key, alt, ctrl, meta, shift }: Html.KeyPayload) => {
  const by = selectionSteps.get(key)

  return by === undefined || alt || ctrl || meta || shift
    ? undefined
    : TurnNavigatorMessage.MovedSelection({ by })
}

const selectedIndex = (
  turns: typeof TurnNavigatorProps.Type.turns,
  { selected, inView }: typeof TurnNavigatorModel.Type,
) => {
  const indices = turnIndices(turns)

  return indices.get(selected ?? -1) ?? indices.get(inView?.active ?? -1) ?? turns.length - 1
}

const shownIndex = (
  turns: typeof TurnNavigatorProps.Type.turns,
  model: typeof TurnNavigatorModel.Type,
) => turnIndices(turns).get(model.pointed ?? -1) ?? selectedIndex(turns, model)

const isSelecting = ({ pointed, selected }: typeof TurnNavigatorModel.Type) =>
  pointed !== null || selected !== null

const railMarks = (
  turns: typeof TurnNavigatorProps.Type.turns,
  model: typeof TurnNavigatorModel.Type,
) => {
  const { inView, height } = model
  const count = markCount(turns.length, height)
  const indices = turnIndices(turns)

  const markOf = (turn: number | undefined) =>
    markOfTurn(indices.get(turn ?? -1) ?? turns.length - 1, turns.length, count)

  const current = markOf(inView?.active)
  const first = markOf(inView?.first)
  const last = markOf(inView?.last)
  const shown = markOfTurn(shownIndex(turns, model), turns.length, count)

  return Array.from({ length: count }, (_, index) => {
    const distance = Math.abs(index - shown)

    return {
      'data-visible': index >= first && index <= last ? '' : undefined,
      'data-current': index === current ? '' : undefined,
      'data-shown': distance === 0 ? '' : undefined,
      'data-near': isSelecting(model) && distance <= 2 ? String(distance) : undefined,
    }
  })
}

export const TurnNavigator = Html.component({
  name: 'TurnNavigator',
  props: TurnNavigatorProps,
  model: TurnNavigatorModel,
  message: TurnNavigatorMessage,
}).make({
  init: () => ({
    inView: null,
    pointed: null,
    selected: null,
    jumping: false,
    height: 480,
    jump: null,
  }),
  update: {
    ReachedTurns: ($, { inView }) => $.evolve({ inView }),
    SettledTimeline: ($) =>
      $.model.jumping ? $.evolve({ selected: null, jumping: false }) : $.model,
    ResizedRail: ($, { height }) => $.evolve({ height }),
    PointedRail: ($, { offset }) => {
      const { turns } = $.props

      return $.evolve({
        pointed:
          offset === null
            ? null
            : (turns[turnAtOffset(offset, turns.length, markCount(turns.length, $.model.height))]
                ?.sequence ?? null),
      })
    },
    MovedSelection: ($, { by }) => {
      const { turns } = $.props
      const index = Math.max(0, Math.min(turns.length - 1, selectedIndex(turns, $.model) + by))

      return $.evolve({
        pointed: null,
        selected: turns[index]?.sequence ?? null,
        jumping: false,
      })
    },
    ClearedSelection: ($) => $.evolve({ selected: null, jumping: false }),
    ClickedRail: ($, { offset }) => {
      const { turns } = $.props

      const index =
        offset === null
          ? selectedIndex(turns, $.model)
          : turnAtOffset(offset, turns.length, markCount(turns.length, $.model.height))

      const turn = turns[index]?.sequence

      return turn === undefined
        ? $.model
        : $.evolve({
            pointed: offset === null ? null : turn,
            selected: turn,
            jumping: true,
            jump: (jump) => ({ turn, count: (jump?.count ?? 0) + 1 }),
          })
    },
  },
  view: (h, model) => {
    const { turns } = h.props
    const shown = shownIndex(turns, model)
    const turn = turns[shown]
    const selected = selectedIndex(turns, model)
    const positionOf = (index: number) => `${index + 1} / ${turns.length}`

    const track = TrackTurns({ turns: turns.length, jump: model.jump })

    return h.nav
      .class('turn-navigator')
      .attr('aria-label', 'Turns')
      .onMount(track)
      .children(
        h.button
          .class('turn-rail')
          .attrs({
            type: 'button',
            role: 'slider',
            'aria-label': 'Jump to turn',
            'aria-orientation': 'vertical',
            'aria-valuemin': '1',
            'aria-valuemax': String(turns.length),
            'aria-valuenow': String(selected + 1),
            'aria-valuetext': `${positionOf(selected)}: ${turns[selected]?.prompt ?? ''}`,
            'data-selecting': isSelecting(model) ? '' : undefined,
          })
          .onMount(TrackRail())
          .on('keydown', railKey, { preventDefault: true })
          .on('blur', TurnNavigatorMessage.ClearedSelection())
          .children(
            railMarks(turns, model).map((mark, index) =>
              h.span.key(String(index)).class('turn-mark').attrs(mark),
            ),
            turn !== undefined &&
              h.span
                .key('preview')
                .class('turn-preview')
                .attr('aria-hidden', 'true')
                .children(
                  h.span
                    .class('turn-heading')
                    .children(
                      h.span.class('turn-prompt').children(turn.prompt),
                      h.span.class('turn-position').children(positionOf(shown)),
                    ),
                  turn.reply !== null && h.span.class('turn-reply').children(turn.reply),
                ),
          ),
      )
  },
})
